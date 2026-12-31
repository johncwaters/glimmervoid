import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';

import { nextBackoffMs } from '../../shared/backoff.ts';
import { MachineChildFrame, MachineFeedFrame, ReceivedVaultFrame } from '../../shared/contracts/machines.ts';
import type { MachineEntry, MachineLinkState, MachineReasonCode, MachineView, SessionSummary } from '../../shared/contracts/machines.ts';
import { isPlainSessionId } from '../../shared/session-link.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import { parseJsonRecord } from '../core/json-core.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { INITIAL_MACHINE_LINK_STATUS, isOverSessionLimit, nextMachineLinkStatus, versionRefusalOf } from './core/machine-link-core.ts';
import type { MachineLinkEvent, MachineLinkStatus, MachinePowerEvent } from './core/machine-link-core.ts';
import { hasSameSleepFields } from './core/machine-power-core.ts';
import { checkMachineInfo, openMachineFeed } from './machine-client.ts';
import type { StoredCredential } from './machine-credentials.ts';

const DASHBOARD_RECONNECT_BACKOFF = { baseMs: 500, maxMs: 30_000, jitter: 'half' } as const;
const NOT_PAIRED_PROBLEM = 'has no pairing on this machine. Remove it, run glimmervoid pair there and add it again.';
const FEED_LOST_PROBLEM = 'dropped the link. Trying again.';
const FEED_UNREADABLE_PROBLEM = 'sent a session list this Glimmervoid cannot read. Update Glimmervoid on both machines.';

interface MachineLinkEvents {
  change: [view: MachineView, frame: MachineFeedFrame | null];
  childFrame: [frame: MachineChildFrame];
  vaultFrame: [frame: ReceivedVaultFrame];
  feedClosed: [];
  stopped: [];
}

interface MachineFrameAccess {
  secret: Buffer;
  origin: string;
  deviceCookie: string;
}

type OutboundMachineView = Omit<MachineView, 'entry'> & { entry: MachineEntry };

interface MachineLink {
  readonly events: EventEmitter<MachineLinkEvents>;
  view(): OutboundMachineView;
  frameAccess(): MachineFrameAccess | null;
  setEntry(entry: MachineEntry): void;
  hasOpenFeed(): boolean;
  isStopped(): boolean;
  notePower(event: MachinePowerEvent): void;
  reconnect(): void;
  start(): void;
  stop(): void;
}

interface MachineLinkOptions {
  entry: MachineEntry;
  isAsleep: boolean;
  failedSleep: string | null;
  readCredential: () => Promise<StoredCredential>;
  homeId: () => string;
  ownBuild: string;
  trackFeed: (feed: WebSocket) => void;
}

type ReadFrame = { kind: 'frame'; frame: MachineFeedFrame } | { kind: 'child-frame'; frame: MachineChildFrame } | { kind: 'vault-frame'; frame: ReceivedVaultFrame } | { kind: 'unknown-type' } | { kind: 'unreadable' };

type LinkedFrame = Extract<ReadFrame, { kind: 'child-frame' | 'vault-frame' }>;

type LinkAttempt = { kind: 'linked'; deviceCookie: string } | { kind: 'not-paired'; event: MachineLinkEvent } | { kind: 'refused'; event: MachineLinkEvent };

const LISTING_FRAME_TYPES: ReadonlySet<unknown> = new Set(MachineFeedFrame.options.map((option) => option.shape.type.value));
const CHILD_FRAME_TYPES: ReadonlySet<unknown> = new Set(MachineChildFrame.options.map((option) => option.shape.type.value));

function withoutForeignRows(frame: MachineFeedFrame): MachineFeedFrame {
  const isOwnRow = ({ id }: SessionSummary): boolean => isPlainSessionId(id);
  return frame.type === 'summary' ? { ...frame, sessions: frame.sessions.filter(isOwnRow) } : { ...frame, changed: frame.changed.filter(isOwnRow) };
}

function readFeedFrame(frameText: string): ReadFrame {
  const record = parseJsonRecord(frameText);
  if (record !== null && CHILD_FRAME_TYPES.has(record.type)) {
    const childFrame = MachineChildFrame.safeParse(record);
    return childFrame.success ? { kind: 'child-frame', frame: childFrame.data } : { kind: 'unreadable' };
  }
  const vaultFrame = ReceivedVaultFrame.safeParse(record);
  if (vaultFrame.success) return { kind: 'vault-frame', frame: vaultFrame.data };
  if (record !== null && !LISTING_FRAME_TYPES.has(record.type)) return { kind: 'unknown-type' };
  const parsed = MachineFeedFrame.safeParse(record);
  return parsed.success ? { kind: 'frame', frame: withoutForeignRows(parsed.data) } : { kind: 'unreadable' };
}

async function tryToLink({ url, readCredential, ownBuild }: { url: string; readCredential: () => Promise<StoredCredential>; ownBuild: string }): Promise<LinkAttempt> {
  const credential = await readCredential();
  if (!credential.ok) return { kind: 'refused', event: { type: 'attempt-failed', problem: credential.problem, reasonCode: 'credentials-unreadable' } };
  if (credential.deviceCookie === null) return { kind: 'not-paired', event: { type: 'attempt-failed', problem: NOT_PAIRED_PROBLEM, reasonCode: 'pairing-lost' } };
  const check = await checkMachineInfo(url, credential.deviceCookie, ownBuild);
  if (check.kind === 'failed') return { kind: 'refused', event: { type: 'attempt-failed', problem: check.problem, reasonCode: check.reasonCode } };
  if (check.kind === 'version-refused') return { kind: 'refused', event: { type: 'version-refused', info: check.info, problem: check.problem, reasonCode: check.reasonCode } };
  return { kind: 'linked', deviceCookie: credential.deviceCookie };
}

type FrameGrant = Pick<MachineFrameAccess, 'secret' | 'deviceCookie'>;

function frameGrantAfter(attempt: LinkAttempt, grant: FrameGrant | null): FrameGrant | null {
  if (attempt.kind === 'linked') return grant?.deviceCookie === attempt.deviceCookie ? grant : { secret: crypto.randomBytes(32), deviceCookie: attempt.deviceCookie };
  const isOnlyUnreachable = attempt.event.type === 'attempt-failed' && attempt.event.reasonCode === null;
  return isOnlyUnreachable ? grant : null;
}

const REFUSED_FRAME_ERROR_PREFIX = 'WS_ERR_';

type FeedEndEvent = Extract<MachineLinkEvent, { type: 'feed-closed' | 'version-refused' }>;

function readFeed(
  feed: WebSocket,
  { ownBuild, canApply, onFrame, onLinkedFrame, onEnded }: {
    ownBuild: string;
    canApply: (frame: MachineFeedFrame) => boolean;
    onFrame: (frame: MachineFeedFrame) => void;
    onLinkedFrame: (read: LinkedFrame) => void;
    onEnded: (event: FeedEndEvent) => void;
  },
): void {
  let isUnreadable = false;
  let versionRefusal: FeedEndEvent | null = null;
  const firstFrameDeadline = setTimeout(() => feed.terminate(), LAUNCH_PROBE_TIMEOUT_MS);
  feed.on('message', (frameBytes) => {
    const read = readFeedFrame(String(frameBytes));
    if (read.kind === 'unknown-type') return;
    if (read.kind === 'child-frame' || read.kind === 'vault-frame') {
      onLinkedFrame(read);
      return;
    }
    if (read.kind === 'unreadable' || !canApply(read.frame)) {
      isUnreadable = true;
      feed.terminate();
      return;
    }
    const refusal = read.frame.info === undefined ? null : versionRefusalOf(read.frame.info, ownBuild);
    if (refusal !== null) {
      versionRefusal = { type: 'version-refused', info: read.frame.info ?? null, ...refusal };
      feed.terminate();
      return;
    }
    if (read.frame.type === 'summary') clearTimeout(firstFrameDeadline);
    onFrame(read.frame);
  });
  feed.on('error', ({ code }) => {
    isUnreadable ||= code?.startsWith(REFUSED_FRAME_ERROR_PREFIX) ?? false;
    feed.terminate();
  });
  feed.once('close', () => {
    clearTimeout(firstFrameDeadline);
    if (versionRefusal !== null) return onEnded(versionRefusal);
    if (isUnreadable) return onEnded({ type: 'feed-closed', problem: FEED_UNREADABLE_PROBLEM, reasonCode: 'not-understood' });
    onEnded({ type: 'feed-closed', problem: FEED_LOST_PROBLEM, reasonCode: null });
  });
}

const QUICK_RETRY_MAX_MS = 2000;
const QUICK_RETRY_COUNT = 120;
const RECOVERED_AFTER_MS = DASHBOARD_RECONNECT_BACKOFF.maxMs;

function retryCapMs(state: MachineLinkState, failuresForReason: number): number {
  const isWorthDiallingFast = state === 'waking' || failuresForReason <= QUICK_RETRY_COUNT;
  return isWorthDiallingFast ? QUICK_RETRY_MAX_MS : DASHBOARD_RECONNECT_BACKOFF.maxMs;
}

function createRetries() {
  let retryTimer: NodeJS.Timeout | null = null;
  let failedAttempts = 0;
  let failuresForReason = 0;
  let lastReasonCode: MachineReasonCode | null = null;
  let linkedAtMs: number | null = null;
  return {
    noteLinked: (): void => { linkedAtMs ??= performance.now(); },
    isWaiting: (): boolean => retryTimer !== null,
    cancel: (): void => {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
    },
    schedule: (connect: () => void, { state, reason }: Pick<MachineLinkStatus, 'state' | 'reason'>): void => {
      const hasRecovered = linkedAtMs !== null && performance.now() - linkedAtMs >= RECOVERED_AFTER_MS;
      linkedAtMs = null;
      const reasonCode = reason?.code ?? null;
      failedAttempts = hasRecovered ? 1 : failedAttempts + 1;
      failuresForReason = hasRecovered || reasonCode !== lastReasonCode ? 1 : failuresForReason + 1;
      lastReasonCode = reasonCode;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, nextBackoffMs({ attempt: failedAttempts, ...DASHBOARD_RECONNECT_BACKOFF, maxMs: retryCapMs(state, failuresForReason) }));
      unrefTimer(retryTimer);
    },
  };
}

function createLinkView({ entry: initialEntry, isAsleep, failedSleep }: Pick<MachineLinkOptions, 'entry' | 'isAsleep' | 'failedSleep'>) {
  const events = new EventEmitter<MachineLinkEvents>();
  let entry = initialEntry;
  let status: MachineLinkStatus = { ...INITIAL_MACHINE_LINK_STATUS, state: isAsleep ? 'asleep' : 'connecting', failedSleep };
  let isStopped = false;
  const view = (): OutboundMachineView => ({ entry, ...status });

  return {
    events,
    view,
    isStopped: (): boolean => isStopped,
    canHold: (frame: MachineFeedFrame): boolean => !isOverSessionLimit(nextMachineLinkStatus(status, { type: 'frame-received', frame })),
    apply: (event: MachineLinkEvent): void => {
      if (isStopped) return;
      const next = nextMachineLinkStatus(status, event);
      if (next === status) return;
      status = next;
      events.emit('change', view(), event.type === 'frame-received' ? event.frame : null);
    },
    setEntry: (changedEntry: MachineEntry): void => {
      if (!hasSameSleepFields(entry, changedEntry)) status = nextMachineLinkStatus(status, { type: 'sleep-fields-changed' });
      entry = changedEntry;
      events.emit('change', view(), null);
    },
    stop: (): void => { isStopped = true; },
  };
}

function emitLinkedFrame(events: MachineLink['events'], read: LinkedFrame): void {
  if (read.kind === 'child-frame') events.emit('childFrame', read.frame);
  if (read.kind === 'vault-frame') events.emit('vaultFrame', read.frame);
}

function createMachineLink({ entry, isAsleep, failedSleep, readCredential, homeId, ownBuild, trackFeed }: MachineLinkOptions): MachineLink {
  const linkView = createLinkView({ entry, isAsleep, failedSleep });
  const { events, view, isStopped, apply } = linkView;
  const retries = createRetries();
  let frameGrant: FrameGrant | null = null;
  let feed: WebSocket | null = null;

  function retryAfter(event: MachineLinkEvent): void {
    if (isStopped()) return;
    apply(event);
    retries.schedule(connect, view());
  }

  function followFeed(openedFeed: WebSocket): void {
    feed = openedFeed;
    trackFeed(openedFeed);
    readFeed(openedFeed, {
      ownBuild, canApply: linkView.canHold,
      onFrame: (frame) => {
        if (isStopped()) return;
        if (frame.type === 'summary') retries.noteLinked();
        apply({ type: 'frame-received', frame });
      },
      onLinkedFrame: (read) => { if (!isStopped()) emitLinkedFrame(events, read); },
      onEnded: (event) => {
        feed = null;
        if (event.type === 'version-refused' || event.reasonCode !== null) frameGrant = null;
        events.emit('feedClosed');
        retryAfter(event);
      },
    });
  }

  async function attemptLink(): Promise<void> {
    apply({ type: 'attempt-started' });
    const attempt = await tryToLink({ url: view().entry.url, readCredential, ownBuild });
    if (isStopped()) return;
    frameGrant = frameGrantAfter(attempt, frameGrant);
    if (attempt.kind === 'refused') return retryAfter(attempt.event);
    if (attempt.kind === 'not-paired') return apply(attempt.event);
    followFeed(openMachineFeed(view().entry.url, attempt.deviceCookie, homeId()));
  }

  function connect(): void {
    attemptLink().catch(() => retryAfter({ type: 'attempt-failed', problem: FEED_LOST_PROBLEM, reasonCode: null }));
  }

  function reconnect(): void {
    feed?.terminate();
    if (isStopped() || !retries.isWaiting()) return;
    retries.cancel();
    connect();
  }

  return {
    events,
    view,
    hasOpenFeed: () => feed !== null,
    isStopped,
    notePower: apply,
    reconnect,
    frameAccess: () => (isStopped() || frameGrant === null ? null : { ...frameGrant, origin: new URL(view().entry.url).origin }),
    setEntry: linkView.setEntry,
    start: connect,
    stop: () => {
      linkView.stop();
      retries.cancel();
      feed?.terminate();
      events.emit('stopped');
    },
  };
}

export { createMachineLink };
export type { MachineFrameAccess, MachineLink };
