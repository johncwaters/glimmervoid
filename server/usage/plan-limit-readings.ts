import type nodeFsPromises from 'node:fs/promises';

import { PlanLimitReadingsFile } from '../../shared/contracts/plan-limit-readings.ts';
import type { StoredPlanLimitReading } from '../../shared/contracts/plan-limit-readings.ts';
import { createJsonStateStore } from '../json-file.ts';
import type { createLaneLog } from '../lanes/lane-log.ts';
import { hasOpenWindow, rateLimitsWithHistory } from './core/plan-limit-history-core.ts';
import { buildAccountPlanLimitsMessage, buildPlanLimitsMessage, isIdleRepost, shouldBroadcastPlanLimits } from './core/usage-statusline-core.ts';
import type { PlanLimitPost, PlanLimitsVendor, RateLimitWindows } from './core/usage-statusline-core.ts';

const UNCHANGED_RESEND_MS = 60_000;
const LAST_POST_CAP = 200;

interface PlanLimitsSnapshot {
  rateLimits: RateLimitWindows | null;
  ts: number;
}

type LimitReading = StoredPlanLimitReading;
type ReadingOwner = Pick<LimitReading, 'vendor' | 'accountId'>;

interface PlanLimitReadingsOptions {
  filePath: string | null;
  fsPromises: typeof nodeFsPromises;
  nowFn: () => number;
  broadcast: (message: Record<string, unknown>) => void;
  isKnownAccount: (accountId: string) => boolean;
  laneLog: Pick<ReturnType<typeof createLaneLog>, 'warn'>;
}

function readingKeyOf({ vendor, accountId }: ReadingOwner): string {
  return accountId === undefined ? vendor : `${vendor}:${accountId ?? ''}`;
}

function messageOf({ vendor, accountId, snapshot }: LimitReading) {
  return accountId === undefined ? buildPlanLimitsMessage(snapshot, vendor) : buildAccountPlanLimitsMessage(snapshot, vendor, accountId);
}

function accountMessagesOf(readings: Iterable<LimitReading>) {
  return [...readings].flatMap(({ vendor, accountId, snapshot }) => {
    if (accountId === undefined) return [];
    const message = buildAccountPlanLimitsMessage(snapshot, vendor, accountId);
    return message ? [message] : [];
  });
}

function restoredReading(stored: LimitReading, live: LimitReading['snapshot'] | undefined): LimitReading {
  if (live === undefined || live.ts < stored.snapshot.ts) return stored;
  return { ...stored, snapshot: { ts: live.ts, rateLimits: rateLimitsWithHistory(stored.snapshot.rateLimits, live.rateLimits, live.ts) } };
}

function createIdleRepostFilter(): (sessionKey: string, post: PlanLimitPost) => boolean {
  const lastPostBySessionKey = new Map<string, PlanLimitPost>();
  return (sessionKey, post) => {
    const lastPost = lastPostBySessionKey.get(sessionKey);
    lastPostBySessionKey.delete(sessionKey);
    lastPostBySessionKey.set(sessionKey, post);
    if (lastPostBySessionKey.size > LAST_POST_CAP) lastPostBySessionKey.delete(lastPostBySessionKey.keys().next().value ?? '');
    return lastPost !== undefined && isIdleRepost(lastPost, post);
  };
}

function createPlanLimitReadings({ filePath, fsPromises, nowFn, broadcast, isKnownAccount, laneLog }: PlanLimitReadingsOptions) {
  const readingsByKey = new Map<string, LimitReading>();
  const sentAtMsByKey = new Map<string, number>();
  let lastSave: Promise<void> = Promise.resolve();
  const isRepostFromIdleSession = createIdleRepostFilter();

  const store = createJsonStateStore<PlanLimitReadingsFile>({
    name: 'plan limits',
    filePath,
    fsPromises,
    nowMs: nowFn,
    warn: laneLog.warn,
    parse: (raw) => PlanLimitReadingsFile.safeParse(raw).data ?? null,
    adopt: (loaded) => {
      for (const stored of loaded?.readings ?? []) restore(stored);
    },
  });

  function send(reading: LimitReading): void {
    sentAtMsByKey.set(readingKeyOf(reading), reading.snapshot.ts);
    const message = messageOf(reading);
    if (message) broadcast(message);
  }

  function isOwnerKnown({ accountId }: ReadingOwner): boolean {
    return accountId === undefined || accountId === null || isKnownAccount(accountId);
  }

  function restore(stored: LimitReading): void {
    if (stored.snapshot.ts > nowFn() || !isOwnerKnown(stored) || !hasOpenWindow(stored.snapshot.rateLimits, nowFn())) return;
    const key = readingKeyOf(stored);
    const restored = restoredReading(stored, readingsByKey.get(key)?.snapshot);
    readingsByKey.set(key, restored);
    send(restored);
  }

  async function save(): Promise<void> {
    await store.load();
    const stored: PlanLimitReadingsFile = { version: 1, readings: [...readingsByKey.values()].filter(isOwnerKnown) };
    await store.write(stored, () => `${JSON.stringify(stored)}\n`);
  }

  function adopt(owner: ReadingOwner, { rateLimits, ts }: PlanLimitsSnapshot): void {
    if (!rateLimits) return;
    const key = readingKeyOf(owner);
    const previous = readingsByKey.get(key)?.snapshot ?? null;
    if (previous && ts < previous.ts) return;
    const reading: LimitReading = { ...owner, snapshot: { ts, rateLimits: rateLimitsWithHistory(previous?.rateLimits ?? null, rateLimits, ts) } };
    readingsByKey.set(key, reading);
    const isDue = ts - (sentAtMsByKey.get(key) ?? 0) >= UNCHANGED_RESEND_MS;
    if (!isDue && !shouldBroadcastPlanLimits(previous, reading.snapshot)) return;
    send(reading);
    lastSave = save().catch((error: unknown) => laneLog.warn('plan limits save failed', { error: String(error) }));
  }

  function adoptPost(vendor: PlanLimitsVendor, sessionId: string, accountId: string | null, post: PlanLimitPost): void {
    if (isRepostFromIdleSession(`${vendor}:${sessionId}`, post)) return;
    adopt({ vendor }, post);
    adopt({ vendor, accountId }, post);
  }

  async function idle(): Promise<void> {
    await lastSave;
    await store.idle();
  }

  function vendorMessage(vendor: PlanLimitsVendor) {
    return buildPlanLimitsMessage(readingsByKey.get(readingKeyOf({ vendor }))?.snapshot, vendor);
  }

  return { load: store.load, adopt, adoptPost, vendorMessage, accountMessages: () => accountMessagesOf(readingsByKey.values()), idle };
}

export { createPlanLimitReadings };
