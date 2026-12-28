import crypto from 'node:crypto';
import type { DeliveryOutcome } from '../../session/core/input-delivery-core.ts';
import { QUIET_ARRIVAL_EVENTS } from '../../session/core/state-machine.ts';
import { clock } from '../../shared/clock.ts';
import { DirectorPersistedState } from '../../shared/contracts/director.ts';
import type { DirectorStateSnapshot } from '../../shared/contracts/director.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { errorMessage } from '../../shared/text.ts';
import { createJsonStateStore } from '../json-file.ts';
import {
  INITIAL_DIRECTOR_STATE,
  applyProposalDecision,
  computeLessonDelta,
  decideDirectorEligibility,
  decideDirectorTurnAction,
  evaluateUsageGuard,
  normalizeProjectKey,
  pruneSessionLessonMemory,
  readDirectorConfig,
  withNewProposal,
} from './core/director-core.ts';
import type {
  DirectorEligibilityDecision,
  DirectorLimitedSessionHint,
  ResolvedDirectorConfig,
  UsageGuardResult,
} from './core/director-core.ts';
import {
  buildDirectorEvalPrompt,
  extractTraceExcerptsForScan,
  parseDirectorEvalResult,
} from './core/director-prompts-core.ts';
import { runEphemeralDirectorLane } from './director-lane-runner.ts';
import { handleDeleteLesson, handleScanLessons, handleUpsertLesson } from './director-lessons-actions.ts';
import type {
  DirectorActionOutcome,
  DirectorDecideProposalInput,
  DirectorRuntime,
  DirectorSession,
  DirectorWiring,
  DirectorWiringDeps,
} from './director-types.ts';

export type {
  DirectorActionOutcome,
  DirectorDecideProposalInput,
  DirectorLessonMutationInput,
  DirectorSession,
  DirectorWiring,
  DirectorWiringDeps,
} from './director-types.ts';

function emptyState(): DirectorPersistedState {
  return { ...INITIAL_DIRECTOR_STATE, lessons: [], proposals: [], sessionLessonMemory: {} };
}

function parsePersistedState(raw: unknown): DirectorPersistedState | null {
  const parsed = DirectorPersistedState.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function canSafelyDeliverNow(session: DirectorSession): boolean {
  if (session._destroyed || session.ephemeral) return false;
  if (session.state === STATES.WAITING) return false;
  if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return false;
  return !session.hasPendingPaste() && !session.isDeliveryInFlight();
}

function currentConfigOf(runtime: DirectorRuntime): ResolvedDirectorConfig {
  return readDirectorConfig(runtime.deps.getConfig().director);
}

function keepSessionIdSetOf(runtime: DirectorRuntime): ReadonlySet<string> {
  const configuredIds = (runtime.deps.getConfig().projects ?? [])
    .map((project) => project.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const liveIds = runtime.deps.listSessions().map((session) => session.id);
  return new Set([...configuredIds, ...liveIds]);
}

function persistState(runtime: DirectorRuntime): void {
  const prunedMemory = pruneSessionLessonMemory(runtime.persisted.sessionLessonMemory, keepSessionIdSetOf(runtime));
  runtime.persisted = { ...runtime.persisted, sessionLessonMemory: prunedMemory };
  runtime.store.write(runtime.persisted, () => JSON.stringify(runtime.persisted, null, 2))
    .catch((error: unknown) => runtime.logger.warn(`[director] failed to persist state: ${errorMessage(error)}`));
}

function snapshotOf(runtime: DirectorRuntime): DirectorStateSnapshot {
  const config = currentConfigOf(runtime);
  const sessionNudgeCounts: Record<string, number> = {};
  for (const [sessionId, counter] of runtime.countersBySession.entries()) {
    sessionNudgeCounts[sessionId] = counter.nudgesSent;
  }
  return {
    enabled: config.enabled,
    mode: config.mode,
    scope: config.scope,
    approvalsCount: runtime.persisted.approvalsCount,
    learningGoal: config.learningGoal,
    usageThresholdPercent: config.usageThresholdPercent,
    usageGuardPaused: runtime.lastUsageGuard.paused,
    usageGuardReason: runtime.lastUsageGuard.reason,
    scanning: runtime.lifecycle === 'scanning',
    lastScanAt: runtime.persisted.lastScanAt,
    lessons: [...runtime.persisted.lessons],
    proposals: [...runtime.persisted.proposals],
    sessionNudgeCounts,
  };
}

function broadcastState(runtime: DirectorRuntime): void {
  runtime.deps.broadcastControl({ type: 'director-state', snapshot: snapshotOf(runtime) });
}

const LESSON_CALLBACKS = { persistState, broadcastState };

function checkUsageGuardFor(runtime: DirectorRuntime, session: DirectorSession): UsageGuardResult {
  const config = currentConfigOf(runtime);
  const limitedSessions: DirectorLimitedSessionHint[] = runtime.deps.listSessions()
    .filter((candidate) => candidate.isWaitingOnRateLimit || candidate._usageLimit !== null)
    .map((candidate) => ({
      agent: candidate.agentId,
      accountId: candidate.accountIdInUse,
      resetsAtMs: candidate._usageLimit?.resetsAtMs ?? null,
    }));
  const usageGuard = evaluateUsageGuard({
    agentId: session.agentId,
    accountId: session.accountIdInUse,
    usageThresholdPercent: config.usageThresholdPercent,
    sessionUsageLimitResetsAtMs: session._usageLimit?.resetsAtMs ?? null,
    isWaitingOnRateLimit: session.isWaitingOnRateLimit,
    planLimits: runtime.deps.readPlanLimits(),
    limitedSessions,
    nowMs: runtime.nowMs(),
  });
  runtime.lastUsageGuard = usageGuard;
  return usageGuard;
}

function checkEligibilityFor(runtime: DirectorRuntime, session: DirectorSession): { eligibility: DirectorEligibilityDecision; usageGuard: UsageGuardResult } {
  const config = currentConfigOf(runtime);
  const usageGuard = checkUsageGuardFor(runtime, session);
  const counter = runtime.countersBySession.get(session.id) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  const hasPendingProposal = runtime.persisted.proposals.some((proposal) => proposal.sessionId === session.id && proposal.status === 'pending');
  const selectedProjectSet = new Set(config.selectedProjects.map((entry) => (entry.includes('/') || entry.includes('\\') ? normalizeProjectKey(entry) : entry)));
  const eligibility = decideDirectorEligibility({
    config,
    session: {
      id: session.id,
      name: session.name,
      path: session.path,
      agentId: session.agentId,
      ephemeral: session.ephemeral,
      state: session.state,
      hasPendingPaste: session.hasPendingPaste(),
      isDeliveryInFlight: session.isDeliveryInFlight(),
      hasOperatorDraft: false,
      hasPendingProposal,
      nudgesSent: counter.nudgesSent,
      lastNudgeAtMs: counter.lastNudgeAtMs,
    },
    pinnedSessionIds: new Set(config.pinnedSessionIds),
    selectedProjectSet,
    usageGuard,
    nowMs: runtime.nowMs(),
  });
  return { eligibility, usageGuard };
}

function recordNudge(runtime: DirectorRuntime, sessionId: string, timestampMs: number): void {
  const previous = runtime.countersBySession.get(sessionId) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  runtime.countersBySession.set(sessionId, { nudgesSent: previous.nudgesSent + 1, lastNudgeAtMs: timestampMs });
}

function recordCooldownOnly(runtime: DirectorRuntime, sessionId: string, timestampMs: number): void {
  const previous = runtime.countersBySession.get(sessionId) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  runtime.countersBySession.set(sessionId, { ...previous, lastNudgeAtMs: timestampMs });
}

function applyTurnEvalAction(runtime: DirectorRuntime, session: DirectorSession, rawEval: Record<string, unknown>, startGeneration: number): void {
  if ((runtime.turnGenerationBySession.get(session.id) ?? 0) !== startGeneration) return;
  if (!canSafelyDeliverNow(session)) return;
  const { eligibility, usageGuard } = checkEligibilityFor(runtime, session);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'usage-guard') broadcastState(runtime);
    return;
  }
  const evalResult = parseDirectorEvalResult(rawEval);
  const action = decideDirectorTurnAction({ mode: currentConfigOf(runtime).mode, evalResult, usageGuard });
  if (action.kind === 'defer') {
    persistState(runtime);
    broadcastState(runtime);
    return;
  }
  const timestampMs = runtime.nowMs();
  if (action.kind === 'auto-send') {
    const delivery: DeliveryOutcome = session.deliver(action.prompt, { when: 'idle', submit: true });
    if (!delivery.ok) return;
    recordNudge(runtime, session.id, timestampMs);
    runtime.persisted = withNewProposal(runtime.persisted, {
      id: runtime.makeId(),
      sessionId: session.id,
      sessionName: session.name,
      projectPath: session.path,
      proposedPrompt: action.prompt,
      reason: action.reason,
      confidence: 'high',
      status: 'sent',
      createdAt: timestampMs,
      decidedAt: timestampMs,
    });
    persistState(runtime);
    broadcastState(runtime);
    return;
  }
  runtime.persisted = withNewProposal(runtime.persisted, {
    id: runtime.makeId(),
    sessionId: session.id,
    sessionName: session.name,
    projectPath: session.path,
    proposedPrompt: action.prompt,
    reason: action.reason,
    confidence: action.confidence,
    status: 'pending',
    createdAt: timestampMs,
    decidedAt: null,
  });
  persistState(runtime);
  broadcastState(runtime);
}

async function runSessionEvaluation(runtime: DirectorRuntime, session: DirectorSession, startGeneration: number): Promise<void> {
  const readTracePage = runtime.deps.readTracePage;
  const tracePage = readTracePage
    ? await readTracePage(session.id, { after: 0, endingAt: 'tail' })
    : { records: [], start: 0, next: 0, reset: false, path: '' };
  const untrustedItems = extractTraceExcerptsForScan([{
    sessionId: session.id,
    sessionName: session.name,
    projectPath: session.path,
    records: tracePage.records,
  }]);
  if (untrustedItems.length === 0) return;

  const previousMemory = runtime.persisted.sessionLessonMemory[session.id] ?? null;
  const lessonDelta = computeLessonDelta(runtime.persisted.lessons, session.path, previousMemory);
  const controller = new AbortController();
  runtime.evalControllersBySession.set(session.id, controller);
  try {
    const rawEval = await runEphemeralDirectorLane({
      spawnLane: runtime.deps.spawnLane,
      activeControllers: runtime.activeControllers,
      controller,
      isStopped: () => runtime.lifecycle === 'stopped',
      nowMs: runtime.nowMs,
      makeId: runtime.makeId,
      laneIdPrefix: 'director:eval',
      laneName: `Director evaluate ${session.name}`,
      untrustedItems,
      promptFor: (resultPath) => buildDirectorEvalPrompt({
        resultPath,
        sessionName: session.name,
        projectPath: session.path,
        applicableLessons: lessonDelta.applicableLessons,
        lessonDeltaSection: lessonDelta.deltaPromptSection,
        lessonsHash: lessonDelta.hash,
      }),
    });
    if (runtime.lifecycle === 'stopped' || rawEval === null) return;
    runtime.persisted = {
      ...runtime.persisted,
      sessionLessonMemory: { ...runtime.persisted.sessionLessonMemory, [session.id]: lessonDelta.memory },
    };
    applyTurnEvalAction(runtime, session, rawEval, startGeneration);
  } finally {
    if (runtime.evalControllersBySession.get(session.id) === controller) {
      runtime.evalControllersBySession.delete(session.id);
    }
  }
}

async function evaluateStoppedSession(runtime: DirectorRuntime, session: DirectorSession): Promise<void> {
  if (runtime.lifecycle === 'stopped' || runtime.evaluatingSessions.has(session.id)) return;
  await runtime.store.load();
  const { eligibility } = checkEligibilityFor(runtime, session);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'usage-guard') broadcastState(runtime);
    return;
  }
  const startGeneration = runtime.turnGenerationBySession.get(session.id) ?? 0;
  runtime.evaluatingSessions.add(session.id);
  try {
    await runSessionEvaluation(runtime, session, startGeneration);
  } catch (error) {
    runtime.logger.warn(`[director] evaluation failed for ${session.id}: ${errorMessage(error)}`);
  } finally {
    runtime.evaluatingSessions.delete(session.id);
  }
}

function handleOperatorInput(runtime: DirectorRuntime, sessionId: string): void {
  runtime.turnGenerationBySession.set(sessionId, (runtime.turnGenerationBySession.get(sessionId) ?? 0) + 1);
  runtime.evalControllersBySession.get(sessionId)?.abort();
  runtime.countersBySession.delete(sessionId);
  const hasPending = runtime.persisted.proposals.some((proposal) => proposal.sessionId === sessionId && proposal.status === 'pending');
  if (!hasPending) return;
  const timestampMs = runtime.nowMs();
  runtime.persisted = {
    ...runtime.persisted,
    proposals: runtime.persisted.proposals.map((proposal) => (
      proposal.sessionId === sessionId && proposal.status === 'pending'
        ? { ...proposal, status: 'skipped', decidedAt: timestampMs }
        : proposal
    )),
  };
  persistState(runtime);
  broadcastState(runtime);
}

async function handleDecideProposal(runtime: DirectorRuntime, input: DirectorDecideProposalInput): Promise<DirectorActionOutcome> {
  if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
  await runtime.store.load();
  const config = currentConfigOf(runtime);
  const timestampMs = runtime.nowMs();
  const outcome = applyProposalDecision(runtime.persisted, {
    ...input,
    learningGoal: config.learningGoal,
    currentMode: config.mode,
    nowMs: timestampMs,
    makeLessonId: runtime.makeId,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };

  if (outcome.deliverPrompt !== null && outcome.targetSessionId !== null) {
    const targetSession = runtime.deps.findSession(outcome.targetSessionId);
    if (!targetSession || !canSafelyDeliverNow(targetSession)) {
      return { ok: false, error: 'Session is no longer idle or has a pending paste.' };
    }
    const delivery = targetSession.deliver(outcome.deliverPrompt, { when: 'idle', submit: true });
    if (!delivery.ok) return { ok: false, error: `Could not deliver prompt (${delivery.reason}).` };
    recordNudge(runtime, targetSession.id, timestampMs);
  }
  if (outcome.deliverPrompt === null && outcome.targetSessionId !== null) {
    recordCooldownOnly(runtime, outcome.targetSessionId, timestampMs);
  }

  runtime.persisted = outcome.nextState;
  if (outcome.hasGraduatedToAutonomous) runtime.deps.updateDirectorMode?.('autonomous');
  persistState(runtime);
  broadcastState(runtime);
  return { ok: true };
}

function buildRuntime(deps: DirectorWiringDeps): DirectorRuntime {
  const logger = deps.logger ?? console;
  const nowMs = deps.nowMs ?? (() => clock.nowMs());
  let runtimeRef: DirectorRuntime | null = null;
  const store = createJsonStateStore({
    name: 'director-state',
    filePath: deps.statePath,
    parse: (raw) => parsePersistedState(raw),
    adopt: (loaded) => {
      if (!runtimeRef) return;
      runtimeRef.persisted = loaded ?? emptyState();
      broadcastState(runtimeRef);
    },
    nowMs,
    warn: (message, fields) => logger.warn(`[director] ${message}: ${JSON.stringify(fields)}`),
  });
  const runtime: DirectorRuntime = {
    deps,
    nowMs,
    makeId: deps.makeId ?? (() => crypto.randomUUID()),
    logger,
    store,
    persisted: emptyState(),
    countersBySession: new Map(),
    activeControllers: new Set(),
    evalControllersBySession: new Map(),
    turnGenerationBySession: new Map(),
    evaluatingSessions: new Set(),
    lifecycle: 'idle',
    lastBroadcastConfigKey: JSON.stringify(readDirectorConfig(deps.getConfig().director)),
    lastUsageGuard: { paused: false, reason: null, highestUsedPercent: null },
  };
  runtimeRef = runtime;
  return runtime;
}

function attachWatchedSession(runtime: DirectorRuntime, session: DirectorSession): void {
  if (session.ephemeral || session.id.startsWith('director:')) return;
  session.on('operator-input', () => handleOperatorInput(runtime, session.id));
  session.on('state-change', ({ to, event }: { to: SessionState; event: string }) => {
    if ((to !== STATES.IDLE && to !== STATES.COMPLETE) || QUIET_ARRIVAL_EVENTS.has(event)) return;
    evaluateStoppedSession(runtime, session).catch((error: unknown) => {
      runtime.logger.warn(`[director] evaluation failed for ${session.id}: ${errorMessage(error)}`);
    });
  });
  session.on('teardown', () => {
    runtime.evalControllersBySession.get(session.id)?.abort();
    runtime.evalControllersBySession.delete(session.id);
    runtime.countersBySession.delete(session.id);
    runtime.turnGenerationBySession.delete(session.id);
  });
}

export function createDirectorWiring(deps: DirectorWiringDeps): DirectorWiring {
  const runtime = buildRuntime(deps);
  return {
    load: () => runtime.store.load(),
    attachSession: (session) => attachWatchedSession(runtime, session),
    getSnapshot: () => snapshotOf(runtime),
    decideProposal: (input) => handleDecideProposal(runtime, input),
    scanLessons: (sessionIds) => handleScanLessons(runtime, LESSON_CALLBACKS, sessionIds),
    async mutateLesson(input) {
      if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
      await runtime.store.load();
      return input.action === 'delete'
        ? handleDeleteLesson(runtime, LESSON_CALLBACKS, input.id)
        : handleUpsertLesson(runtime, LESSON_CALLBACKS, input);
    },
    async resetSession(sessionId) {
      if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
      await runtime.store.load();
      runtime.countersBySession.delete(sessionId);
      const nextMemory = { ...runtime.persisted.sessionLessonMemory };
      delete nextMemory[sessionId];
      runtime.persisted = { ...runtime.persisted, sessionLessonMemory: nextMemory };
      persistState(runtime);
      broadcastState(runtime);
      return { ok: true };
    },
    notifyConfigChanged: () => {
      const nextConfig = currentConfigOf(runtime);
      if (!nextConfig.enabled) {
        for (const controller of runtime.activeControllers) controller.abort();
      }
      const nextKey = JSON.stringify(nextConfig);
      if (nextKey === runtime.lastBroadcastConfigKey) return;
      runtime.lastBroadcastConfigKey = nextKey;
      broadcastState(runtime);
    },
    async stop() {
      runtime.lifecycle = 'stopped';
      for (const controller of runtime.activeControllers) controller.abort();
      runtime.activeControllers.clear();
      runtime.evalControllersBySession.clear();
      await runtime.store.idle();
    },
  };
}
