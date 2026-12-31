import { compareReleaseVersions } from '../../../shared/build-channel.ts';
import { MACHINE_UPDATE_MIN_PROTOCOL } from '../../../shared/contracts/machines.ts';
import type { MachineUpdateDirection, MachineUpdateState, MachineView } from '../../../shared/contracts/machines.ts';
import { protocolSkewOf } from './machine-link-core.ts';

type MachineUpdateEvent =
  | 'start-sync'
  | 'peer-restarting'
  | 'deferred-for-unkept'
  | 'sync-failed'
  | 'no-action-needed'
  | 'peer-matched';

type MachineSyncAction =
  | { kind: 'none' }
  | { kind: 'self-update-release' }
  | { kind: 'peer-update-release'; fallbackToBinaryPush: boolean }
  | { kind: 'peer-push-binary' };

interface MachineSyncFacts {
  direction: MachineUpdateDirection | null;
  ownVersion: string | null;
  ownBuild: string;
  remoteBuild: string | null;
  remoteProtocol: number | null;
  canSelfUpdateFromRelease: boolean;
  canPushOwnBinary: boolean;
}

const RELEASE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const BASE_RETRY_BACKOFF_MS = 30_000;
const MAX_RETRY_BACKOFF_MS = 15 * 60_000;
const NO_RELEASE_RETRY_MS = 15 * 60_000;
const RESTART_RECOVERY_TIMEOUT_MS = 2 * 60_000;
const TRANSIENT_CHECK_FAILURE_REASONS = new Set(['release-check-failed', 'update-check-failed']);

const TRANSITIONS: Readonly<Record<MachineUpdateState, Readonly<Partial<Record<MachineUpdateEvent, MachineUpdateState>>>>> = {
  idle: { 'start-sync': 'syncing' },
  syncing: {
    'peer-restarting': 'restarting',
    'deferred-for-unkept': 'waiting-for-idle',
    'sync-failed': 'failed',
    'no-action-needed': 'idle',
  },
  restarting: { 'start-sync': 'syncing', 'peer-matched': 'idle', 'sync-failed': 'failed' },
  'waiting-for-idle': { 'start-sync': 'syncing', 'peer-restarting': 'restarting', 'peer-matched': 'idle' },
  failed: { 'start-sync': 'syncing', 'peer-matched': 'idle' },
};

function nextMachineUpdateState(current: MachineUpdateState, event: MachineUpdateEvent): MachineUpdateState {
  return TRANSITIONS[current][event] ?? current;
}

function extractSemverFromBuild(build: string | null | undefined): string | null {
  if (!build) return null;
  const candidate = build.trim().split('+')[0]?.replace(/^v/, '') ?? '';
  return RELEASE_SEMVER_RE.test(candidate) ? candidate : null;
}

function isBinariesPendingReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && (reason === 'binaries-pending' || reason.startsWith('release-binaries-pending:'));
}

function isTransientCheckFailureReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && TRANSIENT_CHECK_FAILURE_REASONS.has(reason);
}

function decidePeerAction(facts: MachineSyncFacts): MachineSyncAction {
  if (facts.remoteProtocol === null || facts.remoteProtocol < MACHINE_UPDATE_MIN_PROTOCOL) return { kind: 'none' };
  const ownVersion = facts.ownVersion ?? extractSemverFromBuild(facts.ownBuild);
  const remoteVersion = extractSemverFromBuild(facts.remoteBuild);
  if (ownVersion !== null && remoteVersion !== null) {
    const semverDiff = compareReleaseVersions(ownVersion, remoteVersion);
    if (semverDiff > 0) return { kind: 'peer-update-release', fallbackToBinaryPush: facts.canPushOwnBinary };
    if (semverDiff === 0) return facts.canPushOwnBinary ? { kind: 'peer-push-binary' } : { kind: 'none' };
  }
  return facts.canPushOwnBinary ? { kind: 'peer-push-binary' } : { kind: 'peer-update-release', fallbackToBinaryPush: false };
}

function decideMachineSyncAction(facts: MachineSyncFacts): MachineSyncAction {
  if (facts.direction === null) return { kind: 'none' };
  if (facts.direction === 'update-this-machine') {
    return facts.canSelfUpdateFromRelease ? { kind: 'self-update-release' } : { kind: 'none' };
  }
  return decidePeerAction(facts);
}

function rawUpdateDirectionOf(view: Pick<MachineView, 'state' | 'info' | 'reason'>): MachineUpdateDirection | null {
  if (view.state === 'connected') return protocolSkewOf(view.info);
  if (view.state === 'incompatible' && (view.reason?.code === 'update-this-machine' || view.reason?.code === 'update-that-machine')) {
    return view.reason.code;
  }
  return null;
}

function updateDirectionOf(view: Pick<MachineView, 'state' | 'info' | 'reason'> & { entry?: Pick<MachineView['entry'], 'url'> }): MachineUpdateDirection | null {
  const direction = rawUpdateDirectionOf(view);
  return direction === 'update-that-machine' && view.entry?.url === null ? null : direction;
}

function syncKeyOf(facts: { direction: MachineUpdateDirection; ownBuild: string; remoteBuild: string | null; remoteProtocol: number | null }): string {
  if (facts.direction === 'update-this-machine') return `${facts.direction}|${facts.ownBuild}`;
  return `${facts.direction}|${facts.ownBuild}|${facts.remoteBuild ?? 'unknown'}|${facts.remoteProtocol ?? 'none'}`;
}

function nextSyncBackoffMs(failureCount: number): number {
  const exponent = Math.max(0, Math.min(failureCount - 1, 5));
  return Math.min(BASE_RETRY_BACKOFF_MS * (2 ** exponent), MAX_RETRY_BACKOFF_MS);
}

export {
  NO_RELEASE_RETRY_MS,
  RESTART_RECOVERY_TIMEOUT_MS,
  decideMachineSyncAction,
  extractSemverFromBuild,
  isBinariesPendingReason,
  isTransientCheckFailureReason,
  nextMachineUpdateState,
  nextSyncBackoffMs,
  syncKeyOf,
  updateDirectionOf,
};
export type { MachineSyncAction, MachineUpdateEvent };
