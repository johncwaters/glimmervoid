import fsp from 'node:fs/promises';
import path from 'node:path';

import { cachedAgentResolvability, isKnownAgentId } from '../../session/adapters/index.ts';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import type { ChildVerbRequestOf, MachineChildReply, MachineSpawnRequest } from '../../shared/contracts/machines.ts';
import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import type { TimerHandle } from '../../shared/timer-deps.ts';
import { prepareRemoteEgressLaunch } from '../sandbox/remote-egress-bridge.ts';
import type { PreparedRemoteEgressLaunch } from '../sandbox/remote-egress-bridge.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { NOTHING_RELAYED } from '../core/placed-child-core.ts';
import { wrapGitWorkspaceWithHydration } from '../git/worktree-sync.ts';
import { isSameHome } from '../machines/linked-home-requests.ts';
import type { LinkedHome } from '../machines/linked-home-requests.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { SPAWN_START_WAIT_LIMIT_MS } from './agent-spawn.ts';
import type { AgentSpawner } from './agent-spawn.ts';
import type { CheckoutResolver } from './checkout-resolution.ts';
import type { ChildChannels } from './child-channels.ts';
import type { ChildRequests } from './child-requests.ts';
import { createHeldChildren } from './held-children.ts';
import type { HeldChild, HeldChildren } from './held-children.ts';

const REPOSITORY_WAIT_MS = 10_000;
const MAX_PENDING_SYNC_BUNDLES = 16;
const PENDING_SYNC_TTL_MS = 120_000;

interface ChildReply {
  status: number;
  body: MachineChildReply;
}

interface PendingSyncBundle {
  home: LinkedHome;
  bundlePath: string;
  bundleDir: string;
  expiresAtMs: number;
  expiryTimer: TimerHandle;
}

interface SyncSlotReservation {
  commit(bundlePath: string, bundleDir: string): ChildReply;
  release(): void;
}

type SyncSlotOutcome = { ok: true; reservation: SyncSlotReservation } | { ok: false; reply: ChildReply };

type RepositoryFolder = { ok: true; repoPath: string } | { ok: false; error: string };

const DONE: ChildReply = { status: 200, body: { ok: true } };
const NOT_HELD = refused(404, 'does not run this session');
const NOT_STARTED_AGAIN = refused(409, 'has not started this session again since it restarted, so nothing was sent; the last news of the session says why');

function refused(status: number, error: string): ChildReply {
  return { status, body: { ok: false, error: error.slice(0, CHILD_MESSAGE_LIMITS.answerErrorChars) } };
}

function doneWithWarning(warning: string | null): ChildReply {
  if (warning === null) return DONE;
  return { status: 200, body: { ok: true, warning: warning.slice(0, CHILD_MESSAGE_LIMITS.answerErrorChars) } };
}

function replyOf({ status, body }: { status: number; body: { ok: true } | { ok: false; error: string } }): ChildReply {
  return body.ok ? DONE : refused(status, body.error);
}

function agentRefusal(agentId: string): string | null {
  if (!isKnownAgentId(agentId)) return `has no agent called ${agentId}`;
  return cachedAgentResolvability(agentId).resolvable === false ? `does not have ${agentId} installed` : null;
}

function scheduleSyncDirRemoval(bundleDir: string, logger: Pick<Console, 'warn'>): void {
  fsp.rm(bundleDir, { recursive: true, force: true }).catch((removeError: unknown) => {
    logger.warn(`[home-children] could not remove staged WIP bundle ${bundleDir}: ${errorMessage(removeError)}`);
  });
}

function duplicateSlotRefusal(existingHome: LinkedHome, callerHome: LinkedHome): ChildReply {
  return isSameHome(existingHome, callerHome)
    ? refused(409, 'a WIP sync bundle is already staged for this session')
    : refused(403, 'another home owns this session id');
}

function createPendingSyncStore(
  heldByChildId: ReadonlyMap<string, HeldChild>,
  { setTimeoutFn, clearTimeoutFn, now, logger }: Pick<AgentApiRuntime, 'setTimeoutFn' | 'clearTimeoutFn' | 'now' | 'logger'>,
) {
  const pendingByChildId = new Map<string, PendingSyncBundle>();
  const reservedHomeByChildId = new Map<string, LinkedHome>();

  function dropExpired(): void {
    const nowMs = now();
    for (const [childId, staged] of pendingByChildId) {
      if (staged.expiresAtMs > nowMs) continue;
      clearTimeoutFn(staged.expiryTimer);
      pendingByChildId.delete(childId);
      scheduleSyncDirRemoval(staged.bundleDir, logger);
    }
  }

  function reserve(home: LinkedHome, childId: string): SyncSlotOutcome {
    dropExpired();
    if (heldByChildId.has(childId)) return { ok: false, reply: refused(409, 'already runs a session with this id') };
    const existingHome = pendingByChildId.get(childId)?.home ?? reservedHomeByChildId.get(childId);
    if (existingHome !== undefined) return { ok: false, reply: duplicateSlotRefusal(existingHome, home) };
    if (pendingByChildId.size + reservedHomeByChildId.size >= MAX_PENDING_SYNC_BUNDLES) return { ok: false, reply: refused(429, 'too many WIP sync bundles are waiting for spawn') };
    reservedHomeByChildId.set(childId, home);
    let isSettled = false;
    const release = (): void => { if (!isSettled) { isSettled = true; reservedHomeByChildId.delete(childId); } };
    const commit = (bundlePath: string, bundleDir: string): ChildReply => {
      if (isSettled || heldByChildId.has(childId)) return refused(409, 'session state changed while staging WIP bundle');
      isSettled = true;
      reservedHomeByChildId.delete(childId);
      const expiryTimer = setTimeoutFn(() => {
        if (pendingByChildId.get(childId)?.bundleDir !== bundleDir) return;
        pendingByChildId.delete(childId);
        scheduleSyncDirRemoval(bundleDir, logger);
      }, PENDING_SYNC_TTL_MS);
      expiryTimer.unref?.();
      pendingByChildId.set(childId, { home, bundlePath, bundleDir, expiresAtMs: now() + PENDING_SYNC_TTL_MS, expiryTimer });
      return DONE;
    };
    return { ok: true, reservation: { commit, release } };
  }

  function take(home: LinkedHome, childId: string): { ok: true; staged: PendingSyncBundle } | { ok: false; reply: ChildReply } {
    dropExpired();
    const staged = pendingByChildId.get(childId);
    if (staged === undefined) return { ok: false, reply: refused(409, 'WIP sync bundle is missing or expired') };
    if (!isSameHome(staged.home, home)) return { ok: false, reply: refused(403, 'WIP sync bundle belongs to another home') };
    clearTimeoutFn(staged.expiryTimer);
    pendingByChildId.delete(childId);
    return { ok: true, staged };
  }

  return { reserve, take };
}

type PendingSyncStore = ReturnType<typeof createPendingSyncStore>;

async function repositoryFolderOf(
  { resolveCheckoutRepo }: CheckoutResolver,
  repositoryKey: string,
  { setTimeoutFn, clearTimeoutFn }: Pick<AgentApiRuntime, 'setTimeoutFn' | 'clearTimeoutFn'>,
): Promise<RepositoryFolder> {
  let waitTimer: TimerHandle | undefined;
  const stillCloning = new Promise<RepositoryFolder>((resolve) => {
    waitTimer = setTimeoutFn(() => resolve({ ok: false, error: `is still cloning ${repositoryKey}. Spawn there again in a moment.` }), REPOSITORY_WAIT_MS);
  });
  const found = resolveCheckoutRepo(repositoryKey).then(
    (resolution): RepositoryFolder => (resolution.ok ? resolution : { ok: false, error: `cannot use ${repositoryKey}: ${resolution.error}` }),
    (error: unknown): RepositoryFolder => ({ ok: false, error: `cannot use ${repositoryKey}: ${errorMessage(error)}` }),
  );
  return Promise.race([found, stillCloning]).finally(() => {
    if (waitTimer !== undefined) clearTimeoutFn(waitTimer);
  });
}

interface ChildEgressHandle {
  spawnEnv: Record<string, string | undefined>;
  closeOnce: () => void;
}

async function prepareChildEgress(
  runtime: Pick<AgentApiRuntime, 'config' | 'sharedEgressAuthority' | 'logger'>,
  home: LinkedHome,
  egressGrant: MachineSpawnRequest['egressGrant'],
): Promise<{ ok: true; handle: ChildEgressHandle | null } | { ok: false; reply: ChildReply }> {
  if (egressGrant === undefined) return { ok: true, handle: null };
  if (runtime.config.sessionSandbox === true) return { ok: false, reply: refused(409, 'this machine has sessionSandbox enabled, which does not compose with home subscription egress; disable sessionSandbox or spawn with egress: "machine"') };
  if (runtime.sharedEgressAuthority === null) return { ok: false, reply: refused(503, 'remote egress bridge is unavailable on this machine') };
  const prepared = await prepareRemoteEgressLaunch({
    authority: runtime.sharedEgressAuthority,
    grant: egressGrant,
    expectedHomeOrigin: home.homeOrigin ?? null,
    logger: runtime.logger,
  });
  if (!prepared.ok) return { ok: false, reply: refused(prepared.status, prepared.error) };
  let activeLaunch: PreparedRemoteEgressLaunch | null = prepared.launch;
  const closeOnce = (): void => {
    if (activeLaunch === null) return;
    const closing = activeLaunch;
    activeLaunch = null;
    closing.close().catch((closeError: unknown) => { runtime.logger.warn(`[home-children] remote egress bridge cleanup failed: ${errorMessage(closeError)}`); });
  };
  return { ok: true, handle: { spawnEnv: prepared.launch.spawnEnv, closeOnce } };
}

function prepareHydrationWorkspace(
  spawnGitWorkspace: AgentApiRuntime['spawnGitWorkspace'],
  stagedBundle: PendingSyncBundle | null,
  wipSync: MachineSpawnRequest['wipSync'],
  childId: string,
  logger: Pick<Console, 'warn'>,
): { gitWorkspace: GitWorkspace | undefined; warningAfterSpawn: () => string | null } {
  if (wipSync === undefined) return { gitWorkspace: undefined, warningAfterSpawn: () => null };
  if (stagedBundle === null || !spawnGitWorkspace) {
    return { gitWorkspace: undefined, warningAfterSpawn: () => 'WIP sync skipped: remote machine has no git worktree workspace configured' };
  }
  let warning: string | null = null;
  let hydrationAttempt: 'none' | 'attempted' = 'none';
  const gitWorkspace = wrapGitWorkspaceWithHydration(
    spawnGitWorkspace,
    { childId, bundlePath: stagedBundle.bundlePath, parentHeadSha: wipSync.parentHeadSha, dirtySnapshotSha: wipSync.dirtySnapshotSha },
    { logger, onAttempted: () => { hydrationAttempt = 'attempted'; }, onWarning: (message) => { warning = message; } },
  );
  return {
    gitWorkspace,
    warningAfterSpawn: () => warning ?? (hydrationAttempt === 'attempted' ? null : 'WIP sync skipped: remote child did not hydrate the staged bundle'),
  };
}

async function cleanupStagedBundle(stagedBundle: PendingSyncBundle | null, logger: Pick<Console, 'warn'>): Promise<void> {
  if (stagedBundle === null) return;
  await fsp.rm(stagedBundle.bundleDir, { recursive: true, force: true }).catch((removeError: unknown) => {
    logger.warn(`[home-children] could not remove staged WIP bundle ${stagedBundle.bundleDir}: ${errorMessage(removeError)}`);
  });
}

function homeSpawnChosenOptions(
  request: Pick<MachineSpawnRequest, 'childId' | 'childName' | 'integrationBranch' | 'outputContract'>,
  gitWorkspace: GitWorkspace | undefined,
  egressHandle: ChildEgressHandle | null,
) {
  return {
    id: request.childId,
    name: request.childName,
    integrationBranch: request.integrationBranch,
    ...(request.outputContract === undefined ? {} : { outputContract: request.outputContract }),
    ...(gitWorkspace === undefined ? {} : { gitWorkspace }),
    ...(egressHandle === null ? {} : { spawnEnv: egressHandle.spawnEnv, onDispose: egressHandle.closeOnce, isHomeEgress: true }),
  };
}

function isDisowned(held: HeldChild): boolean {
  return held.phase === 'disowned';
}

function createHomeSpawner(runtime: AgentApiRuntime, { forget, giveParent, heldByChildId }: HeldChildren, { spawn }: AgentSpawner, checkoutResolver: CheckoutResolver, pendingSync: PendingSyncStore) {
  const { listAllSessions, logger, spawnGitWorkspace } = runtime;

  async function startChild(home: LinkedHome, held: HeldChild, request: MachineSpawnRequest): Promise<ChildReply> {
    const { childId, parent, repositoryKey, work, wipSync, egressGrant } = request;
    const taken = wipSync === undefined ? null : pendingSync.take(home, childId);
    if (taken !== null && !taken.ok) return taken.reply;
    const stagedBundle = taken === null ? null : taken.staged;
    let egressHandle: ChildEgressHandle | null = null;
    try {
      const folder = await repositoryFolderOf(checkoutResolver, repositoryKey, runtime);
      if (!folder.ok) return refused(409, folder.error);
      if (isDisowned(held)) return refused(409, 'was told to drop this session before it started');
      const preparedEgress = await prepareChildEgress(runtime, home, egressGrant);
      if (!preparedEgress.ok) return preparedEgress.reply;
      egressHandle = preparedEgress.handle;
      if (isDisowned(held)) { egressHandle?.closeOnce(); return refused(409, 'was told to drop this session before it started'); }
      const homeParent = giveParent(held, { id: parent.id, name: parent.name, path: path.resolve(folder.repoPath), dangerouslySkipPermissions: parent.skipsPermissions, saneYolo: parent.saneYolo });
      const { gitWorkspace, warningAfterSpawn } = prepareHydrationWorkspace(spawnGitWorkspace, stagedBundle, wipSync, childId, logger);
      const outcome = await spawn(homeParent, work, clock.nowMs() + SPAWN_START_WAIT_LIMIT_MS, homeSpawnChosenOptions(request, gitWorkspace, egressHandle));
      if (!outcome.ok) egressHandle?.closeOnce();
      return outcome.ok ? doneWithWarning(warningAfterSpawn()) : refused(outcome.status, `did not start it: ${outcome.error}`);
    } catch (startError) {
      egressHandle?.closeOnce();
      throw startError;
    } finally {
      await cleanupStagedBundle(stagedBundle, logger);
    }
  }

  async function spawnForHome(home: LinkedHome, request: MachineSpawnRequest): Promise<ChildReply> {
    const { homeId, deviceId, linkKind } = home;
    const { childId, parent, work } = request;
    if (heldByChildId.has(childId) || listAllSessions().some(({ id }) => id === childId || id === parent.id)) return refused(409, 'already runs a session with this id');
    const unusableAgent = agentRefusal(work.agent);
    if (unusableAgent !== null) return refused(400, unusableAgent);
    if (heldByChildId.size >= CHILD_MESSAGE_LIMITS.listedChildren) return refused(429, 'already holds as many spawned sessions as it can list');
    const held: HeldChild = { homeId, deviceId, ...(linkKind === undefined ? {} : { linkKind }), childId, parent: null, phase: 'held', relayed: NOTHING_RELAYED, isWorktreeKept: false };
    heldByChildId.set(childId, held);
    try {
      const reply = await startChild(home, held, request);
      if (!reply.body.ok) forget(held);
      return reply;
    } catch (error) {
      forget(held);
      logger.warn(`[home-children] could not start ${childId}: ${errorMessage(error)}`);
      return refused(500, 'could not start it. Its server log says why.');
    }
  }

  return { spawnForHome };
}

function createHomeChildren(runtime: AgentApiRuntime, channels: ChildChannels, spawner: AgentSpawner, { answerChild, closeChild, sendToLiveChild }: ChildRequests, checkoutResolver: CheckoutResolver) {
  const { channelsByChildId, childRecord } = runtime;
  const heldChildren = createHeldChildren(runtime, channels);
  const { endForHome, heldByChildId, noteSettled, rehold, startReplay } = heldChildren;
  const pendingSync = createPendingSyncStore(heldByChildId, runtime);
  const { spawnForHome } = createHomeSpawner(runtime, heldChildren, spawner, checkoutResolver, pendingSync);

  async function afterSaving(childId: string, reply: ChildReply | Promise<ChildReply>): Promise<ChildReply> {
    const readyReply = await reply;
    const saveProblem = await childRecord.saveProblemOf(childId);
    return readyReply.body.ok && saveProblem !== null ? refused(503, `could not save this, so a restart there may undo it: ${saveProblem}`) : readyReply;
  }

  function toHeldChannel(home: LinkedHome, childId: string, act: (channel: AgentChannel, held: HeldChild) => ChildReply | Promise<ChildReply>): Promise<ChildReply> {
    const held = heldByChildId.get(childId);
    const channel = channelsByChildId.get(childId);
    if (held === undefined || channel === undefined || !isSameHome(held, home)) return Promise.resolve(NOT_HELD);
    return afterSaving(childId, act(channel, held));
  }

  async function closeForHome(home: LinkedHome, childId: string, { discard, cause }: ChildVerbRequestOf<'close'>): Promise<ChildReply> {
    const held = heldByChildId.get(childId);
    if (cause === 'parent-ended' && held !== undefined && isSameHome(held, home)) {
      endForHome(held);
      return afterSaving(childId, DONE);
    }
    return toHeldChannel(home, childId, async (channel, { phase }) => {
      const reply = replyOf(await closeChild(channel, discard));
      if (held !== undefined && phase === 'waiting' && childRecord.hasEnded(childId)) noteSettled(held);
      return reply;
    });
  }

  return {
    startReplay, rehold,
    stopHolding: (childId: string): void => { heldByChildId.delete(childId); },
    reserveSyncSlot: pendingSync.reserve,
    spawn: (home: LinkedHome, request: MachineSpawnRequest): Promise<ChildReply> => afterSaving(request.childId, spawnForHome(home, request)),
    send: (home: LinkedHome, childId: string, { text }: ChildVerbRequestOf<'send'>): Promise<ChildReply> =>
      toHeldChannel(home, childId, async (channel, { phase }) => (phase === 'waiting' ? NOT_STARTED_AGAIN : replyOf(await sendToLiveChild(channel, text)))),
    answer: (home: LinkedHome, childId: string, request: ChildVerbRequestOf<'answer'>): Promise<ChildReply> =>
      toHeldChannel(home, childId, (channel) => replyOf(answerChild(channel, request))),
    close: closeForHome,
  };
}

type HomeChildren = ReturnType<typeof createHomeChildren>;

export { createHomeChildren };
export type { HomeChildren };
