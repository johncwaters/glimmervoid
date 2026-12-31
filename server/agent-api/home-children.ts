import path from 'node:path';

import { cachedAgentResolvability, isKnownAgentId } from '../../session/adapters/index.ts';
import type { ChildVerbRequestOf, MachineChildReply, MachineSpawnRequest } from '../../shared/contracts/machines.ts';
import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { NOTHING_RELAYED } from '../core/placed-child-core.ts';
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

interface ChildReply {
  status: number;
  body: MachineChildReply;
}

type RepositoryFolder = { ok: true; repoPath: string } | { ok: false; error: string };

const DONE: ChildReply = { status: 200, body: { ok: true } };
const NOT_HELD = refused(404, 'does not run this session');
const NOT_STARTED_AGAIN = refused(409, 'has not started this session again since it restarted, so nothing was sent; the last news of the session says why');

function refused(status: number, error: string): ChildReply {
  return { status, body: { ok: false, error: error.slice(0, CHILD_MESSAGE_LIMITS.answerErrorChars) } };
}

function replyOf({ status, body }: { status: number; body: { ok: true } | { ok: false; error: string } }): ChildReply {
  return body.ok ? DONE : refused(status, body.error);
}

function agentRefusal(agentId: string): string | null {
  if (!isKnownAgentId(agentId)) return `has no agent called ${agentId}`;
  return cachedAgentResolvability(agentId).resolvable === false ? `does not have ${agentId} installed` : null;
}

async function repositoryFolderOf({ resolveCheckoutRepo }: CheckoutResolver, repositoryKey: string): Promise<RepositoryFolder> {
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const stillCloning = new Promise<RepositoryFolder>((resolve) => {
    waitTimer = setTimeout(() => resolve({ ok: false, error: `is still cloning ${repositoryKey}. Spawn there again in a moment.` }), REPOSITORY_WAIT_MS);
  });
  const found = resolveCheckoutRepo(repositoryKey).then(
    (resolution): RepositoryFolder => (resolution.ok ? resolution : { ok: false, error: `cannot use ${repositoryKey}: ${resolution.error}` }),
    (error: unknown): RepositoryFolder => ({ ok: false, error: `cannot use ${repositoryKey}: ${errorMessage(error)}` }),
  );
  return Promise.race([found, stillCloning]).finally(() => clearTimeout(waitTimer));
}

function createHomeSpawner({ listAllSessions, logger }: AgentApiRuntime, { forget, giveParent, heldByChildId }: HeldChildren, { spawn }: AgentSpawner, checkoutResolver: CheckoutResolver) {
  async function startChild(held: HeldChild, { childId, childName, parent, repositoryKey, integrationBranch, work, outputContract }: MachineSpawnRequest): Promise<ChildReply> {
    const folder = await repositoryFolderOf(checkoutResolver, repositoryKey);
    if (!folder.ok) return refused(409, folder.error);
    if (held.phase === 'disowned') return refused(409, 'was told to drop this session before it started');
    const homeParent = giveParent(held, { id: parent.id, name: parent.name, path: path.resolve(folder.repoPath), dangerouslySkipPermissions: parent.skipsPermissions, saneYolo: parent.saneYolo });
    const outcome = await spawn(homeParent, work, clock.nowMs() + SPAWN_START_WAIT_LIMIT_MS, { id: childId, name: childName, integrationBranch, ...(outputContract === undefined ? {} : { outputContract }) });
    return outcome.ok ? DONE : refused(outcome.status, `did not start it: ${outcome.error}`);
  }

  async function spawnForHome({ homeId, deviceId }: LinkedHome, request: MachineSpawnRequest): Promise<ChildReply> {
    const { childId, parent, work } = request;
    if (heldByChildId.has(childId) || listAllSessions().some(({ id }) => id === childId || id === parent.id)) return refused(409, 'already runs a session with this id');
    const unusableAgent = agentRefusal(work.agent);
    if (unusableAgent !== null) return refused(400, unusableAgent);
    if (heldByChildId.size >= CHILD_MESSAGE_LIMITS.listedChildren) return refused(429, 'already holds as many spawned sessions as it can list');
    const held: HeldChild = { homeId, deviceId, childId, parent: null, phase: 'held', relayed: NOTHING_RELAYED, isWorktreeKept: false };
    heldByChildId.set(childId, held);
    try {
      const reply = await startChild(held, request);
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
  const { spawnForHome } = createHomeSpawner(runtime, heldChildren, spawner, checkoutResolver);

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
