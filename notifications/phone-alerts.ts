import { loadJsonStateFileSync, jsonStateLoadError, loadedJsonValue, writeJsonAtomic } from '../server/json-file.ts';
import { createSerialQueue } from '../server/spawn-gate.ts';
import { clock } from '../shared/clock.ts';
import { PhoneAlertsFile } from '../shared/contracts/phone-alerts.ts';
import type { PhoneAlert } from '../shared/contracts/phone-alerts.ts';
import { errorMessage } from '../shared/text.ts';
import { continueOperatorActivity, decidePhoneEscalation } from './core/phone-escalation-core.ts';
import type { OperatorActivity } from './core/phone-escalation-core.ts';

const ALERT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const CLOCK_STEP_TOLERANCE_MS = 10_000;
const DEFAULT_RETRY_INTERVAL_MS = 60_000;
const DEFAULT_PHONE_ESCALATION_MS = 300_000;

type PhoneSendOutcome =
  | { kind: 'delivered'; isUnconfirmed?: boolean }
  | { kind: 'refused' }
  | { kind: 'retry'; retryAfterMs?: number };

interface PhoneTarget {
  id: string;
  role?: 'phone-push' | 'phone-push-fallback';
  rateLimitKey: string;
  groupWindowMs: number;
  nextBatchOf: (alerts: readonly PhoneAlert[]) => readonly PhoneAlert[];
  send: (alerts: readonly PhoneAlert[]) => Promise<PhoneSendOutcome>;
}

interface PhoneAlertsOptions {
  filePath: string;
  targets: () => readonly PhoneTarget[];
  isHeld?: (alert: PhoneAlert) => boolean;
  phoneEscalationMs?: number;
  retryIntervalMs?: number;
  warn?: (message: string) => void;
}

function isWaitingFor(alert: PhoneAlert, targetId: string): boolean {
  return alert.sends?.some((send) => send.targetId === targetId && !send.isRefused) === true;
}

function setRefused(alert: PhoneAlert, targetId: string, isRefused: boolean): void {
  alert.sends = alert.sends?.map((send) => (send.targetId === targetId ? { targetId, isRefused } : send)) ?? null;
}

function withRefusalsForgotten(alert: PhoneAlert): PhoneAlert['sends'] {
  return alert.sends?.map(({ targetId }) => ({ targetId, isRefused: false })) ?? null;
}

function addressTo(alert: PhoneAlert, targets: readonly PhoneTarget[]): void {
  const knownSends = alert.sends ?? [];
  const newTargets = alert.hasReachedPhone ? [] : targets.filter(({ id }) => !knownSends.some(({ targetId }) => targetId === id));
  alert.sends = [...knownSends, ...newTargets.map(({ id }) => ({ targetId: id, isRefused: false }))];
}

function createPhoneAlerts({
  filePath,
  targets,
  isHeld = () => false,
  phoneEscalationMs = DEFAULT_PHONE_ESCALATION_MS,
  retryIntervalMs = DEFAULT_RETRY_INTERVAL_MS,
  warn = console.warn,
}: PhoneAlertsOptions) {
  const alertsBySessionId = new Map<string, PhoneAlert>();
  let resumeGraceEndsAtMs = clock.nowMs() + retryIntervalMs;
  const pausedUntilMsByRateLimitKey = new Map<string, number>();
  const targetIdsInFlight = new Set<string>();
  const writeQueue = createSerialQueue();
  let savedText: string | null = null;
  let latestClockMs = 0;
  let operatorActivity: OperatorActivity | null = null;
  let refusalGeneration = 0;
  let recheckTimer: NodeJS.Timeout | null = null;
  let isStopped = false;

  function loadSavedAlerts(): void {
    const outcome = loadJsonStateFileSync({ filePath, parse: (raw) => PhoneAlertsFile.safeParse(raw).data ?? null });
    if (outcome.status === 'quarantined') warn(`[phone-alerts] the saved alerts were damaged, moved to ${outcome.movedTo}`);
    if (outcome.status === 'unreadable') {
      warn(`[phone-alerts] the saved alerts are unreadable: ${errorMessage(jsonStateLoadError(outcome))}`);
      return;
    }
    const savedAlerts = loadedJsonValue(outcome)?.alerts ?? [];
    for (const alert of savedAlerts) {
      if (!alertsBySessionId.has(alert.sessionId)) alertsBySessionId.set(alert.sessionId, { ...alert, sends: withRefusalsForgotten(alert) });
    }
    latestClockMs = Math.max(latestClockMs, ...savedAlerts.map(({ raisedAtMs }) => raisedAtMs));
    savedText = JSON.stringify(savedAlerts);
  }

  function serializedAlerts(): string {
    return JSON.stringify([...alertsBySessionId.values()]);
  }

  function save(): void {
    if (savedText === null) return;
    const alertsText = serializedAlerts();
    if (alertsText === savedText) return;
    savedText = alertsText;
    void writeQueue
      .run(() => writeJsonAtomic(filePath, { version: 1, alerts: JSON.parse(alertsText) }, { mode: 0o600, mkdir: true }))
      .catch((error) => {
        savedText = '';
        warn(`[phone-alerts] write failed: ${errorMessage(error)}`);
      });
  }

  function restartWaitsIfClockMovedBack(nowMs: number): void {
    const hasClockMovedBack = nowMs < latestClockMs - CLOCK_STEP_TOLERANCE_MS;
    latestClockMs = nowMs;
    if (!hasClockMovedBack) return;
    pausedUntilMsByRateLimitKey.clear();
    operatorActivity = null;
    resumeGraceEndsAtMs = nowMs;
    for (const alert of alertsBySessionId.values()) alert.raisedAtMs = nowMs;
  }

  function waitBeforeEscalatingMs(alert: PhoneAlert, nowMs: number): number {
    if (alert.sends !== null) return 0;
    const remainingWaitMs = alert.raisedAtMs + phoneEscalationMs - nowMs;
    if (remainingWaitMs > 0) return remainingWaitMs;
    const decision = decidePhoneEscalation({ pendingSinceMs: alert.raisedAtMs, operatorActivity, nowMs, phoneEscalationMs });
    if (decision.action === 'wait') return decision.delayMs;
    if (decision.action === 'seen') alertsBySessionId.delete(alert.sessionId);
    return 0;
  }

  function advanceAlert(alert: PhoneAlert, liveTargets: readonly PhoneTarget[], nowMs: number): number {
    if (nowMs - alert.raisedAtMs >= ALERT_LIFETIME_MS) {
      alertsBySessionId.delete(alert.sessionId);
      return Infinity;
    }
    const waitMs = waitBeforeEscalatingMs(alert, nowMs);
    if (waitMs > 0) return waitMs;
    if (!alertsBySessionId.has(alert.sessionId)) return Infinity;
    if (alert.sends === null && isHeld(alert)) return Infinity;
    addressTo(alert, liveTargets);
    if (alert.hasReachedPhone && alert.sends?.length === 0) alertsBySessionId.delete(alert.sessionId);
    return Infinity;
  }

  function isPhonePushExpected(alert: PhoneAlert, liveTargets: readonly PhoneTarget[], nowMs: number): boolean {
    return liveTargets.some(({ id, role, rateLimitKey }) => role === 'phone-push' && isWaitingFor(alert, id) && (pausedUntilMsByRateLimitKey.get(rateLimitKey) ?? 0) <= nowMs);
  }

  function canSendTo(target: PhoneTarget, alert: PhoneAlert, liveTargets: readonly PhoneTarget[], nowMs: number): boolean {
    if (!isWaitingFor(alert, target.id)) return false;
    return target.role !== 'phone-push-fallback' || !isPhonePushExpected(alert, liveTargets, nowMs);
  }

  function sendNextBatch(target: PhoneTarget, liveTargets: readonly PhoneTarget[], nowMs: number): number {
    if (targetIdsInFlight.has(target.id)) return Infinity;
    const waitingAlerts = [...alertsBySessionId.values()].filter((alert) => canSendTo(target, alert, liveTargets, nowMs));
    const pausedUntilMs = pausedUntilMsByRateLimitKey.get(target.rateLimitKey);
    if (waitingAlerts.length === 0) {
      if (pausedUntilMs !== undefined && pausedUntilMs <= nowMs) pausedUntilMsByRateLimitKey.delete(target.rateLimitKey);
      return Infinity;
    }
    if (pausedUntilMs === undefined && target.groupWindowMs > 0) {
      pausedUntilMsByRateLimitKey.set(target.rateLimitKey, nowMs + target.groupWindowMs);
      return target.groupWindowMs;
    }
    if (pausedUntilMs !== undefined && pausedUntilMs > nowMs) return pausedUntilMs - nowMs;
    void sendBatch(target, target.nextBatchOf(waitingAlerts));
    return Infinity;
  }

  async function sendBatch(target: PhoneTarget, batch: readonly PhoneAlert[]): Promise<void> {
    targetIdsInFlight.add(target.id);
    const generationAtSend = refusalGeneration;
    const outcome = await target.send(batch).catch((error): PhoneSendOutcome => {
      warn(`[phone-alerts] send to ${target.id} threw: ${errorMessage(error)}`);
      return { kind: 'retry' };
    });
    targetIdsInFlight.delete(target.id);
    const isOutdatedRefusal = outcome.kind === 'refused' && generationAtSend !== refusalGeneration;
    if (!isOutdatedRefusal) settleBatch(target, batch.filter((alert) => alertsBySessionId.get(alert.sessionId) === alert), outcome);
    save();
    recheck();
  }

  function targetIdsSatisfiedBy({ id, role }: PhoneTarget): Set<string> {
    if (role === undefined) return new Set([id]);
    return new Set([id, ...targets().filter((target) => target.role !== undefined && target.role !== role).map((target) => target.id)]);
  }

  function settleBatch(target: PhoneTarget, liveBatch: readonly PhoneAlert[], outcome: PhoneSendOutcome): void {
    const { id: targetId, rateLimitKey } = target;
    if (outcome.kind === 'refused') {
      for (const alert of liveBatch) setRefused(alert, targetId, true);
      return;
    }
    if (outcome.kind === 'retry') {
      pausedUntilMsByRateLimitKey.set(rateLimitKey, clock.nowMs() + Math.max(retryIntervalMs, outcome.retryAfterMs ?? 0));
      for (const alert of liveBatch) moveBehindOthers(alert);
      return;
    }
    const satisfiedTargetIds = outcome.isUnconfirmed ? new Set([targetId]) : targetIdsSatisfiedBy(target);
    for (const alert of liveBatch) {
      alert.hasReachedPhone = true;
      alert.sends = alert.sends?.filter((send) => !satisfiedTargetIds.has(send.targetId)) ?? [];
    }
    for (const alert of alertsBySessionId.values()) setRefused(alert, targetId, false);
  }

  function moveBehindOthers(alert: PhoneAlert): void {
    alertsBySessionId.delete(alert.sessionId);
    alertsBySessionId.set(alert.sessionId, alert);
  }

  function wakeIn(delayMs: number): void {
    if (recheckTimer !== null) clearTimeout(recheckTimer);
    recheckTimer = null;
    if (!Number.isFinite(delayMs)) return;
    recheckTimer = setTimeout(recheck, Math.min(delayMs, ALERT_LIFETIME_MS));
    recheckTimer.unref();
  }

  function recheck(): void {
    if (isStopped) return;
    if (savedText === null) loadSavedAlerts();
    const nowMs = clock.nowMs();
    restartWaitsIfClockMovedBack(nowMs);
    if (alertsBySessionId.size > 0 && nowMs < resumeGraceEndsAtMs) {
      wakeIn(resumeGraceEndsAtMs - nowMs);
      return;
    }
    const liveTargets = targets();
    const waitsMs = [...alertsBySessionId.values()].map((alert) => advanceAlert(alert, liveTargets, nowMs));
    save();
    waitsMs.push(...liveTargets.map((target) => sendNextBatch(target, liveTargets, nowMs)));
    if (savedText === null) waitsMs.push(retryIntervalMs);
    wakeIn(Math.min(...waitsMs));
  }

  recheck();

  return {
    raise(sessionId: string, category: string, message: string): void {
      if (isStopped) return;
      alertsBySessionId.delete(sessionId);
      alertsBySessionId.set(sessionId, { sessionId, category, message, raisedAtMs: clock.nowMs(), hasReachedPhone: false, sends: null });
      save();
      recheck();
    },
    clear(sessionId: string): void {
      if (isStopped) return;
      if (!alertsBySessionId.delete(sessionId)) return;
      save();
    },
    noteOperatorActivity(): void {
      operatorActivity = continueOperatorActivity(operatorActivity, clock.nowMs(), phoneEscalationMs);
    },
    recheck,
    retryRefused(): void {
      refusalGeneration += 1;
      for (const alert of alertsBySessionId.values()) alert.sends = withRefusalsForgotten(alert);
      recheck();
    },
    stop(): void {
      isStopped = true;
      wakeIn(Infinity);
    },
    idle: () => writeQueue.idle(),
  };
}

type PhoneAlerts = ReturnType<typeof createPhoneAlerts>;

export { createPhoneAlerts };
export type { PhoneAlerts, PhoneSendOutcome, PhoneTarget };
