import path from 'node:path';

import { cachedAgentResolvability, isKnownAgentId } from '../../session/adapters/index.ts';
import type { ChildVerbRequestOf, MachineChildReply, MachineSpawnRequest } from '../../shared/contracts/machines.ts';
import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { NOTHING_RELAYED } from '../core/placed-child-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { SPAWN_START_WAIT_LIMIT_MS } from './agent-spawn.ts';
import type { AgentSpawner } from './agent-spawn.ts';
import type { CheckoutResolver } from './checkout-resolution.ts';
import type { ChildChannels } from './child-channels.ts';
import type { ChildRequests } from './child-requests.ts';
import { createHeldChildren } from './held-children.ts';
import type { ChildCaller, HeldChild } from './held-children.ts';
import { createHomeParent } from './home-parent.ts';

const REPOSITORY_WAIT_MS = 10_000;

interface ChildReply {
  status: number;
  body: MachineChildReply;
}

type RepositoryFolder = { ok: true; repoPath: string } | { ok: false; error: string };

const DONE: ChildReply = { status: 200, body: { ok: true } };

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

function createHomeChildren(runtime: AgentApiRuntime, channels: ChildChannels, { spawn }: AgentSpawner, { answerChild, closeChild, sendToLiveChild }: ChildRequests, checkoutResolver: CheckoutResolver) {
  const { channelsByChildId, listAllSessions, logger } = runtime;
  const { endForHome, forget, heldByChildId, noteSettled, relayNews, startReplay } = createHeldChildren(runtime, channels);

  async function startChild(held: HeldChild, { childId, childName, parent, repositoryKey, integrationBranch, work }: MachineSpawnRequest): Promise<ChildReply> {
    const folder = await repositoryFolderOf(checkoutResolver, repositoryKey);
    if (!folder.ok) return refused(409, folder.error);
    if (held.phase === 'disowned') return refused(409, 'was told to drop this session before it started');
    held.parent = createHomeParent({ id: parent.id, name: parent.name, path: path.resolve(folder.repoPath), dangerouslySkipPermissions: parent.skipsPermissions, saneYolo: parent.saneYolo }, {
      onNews: () => relayNews(held),
      onWorktreeKept: () => { held.isWorktreeKept = true; },
      onChildSettled: () => noteSettled(held),
    });
    const outcome = await spawn(held.parent, work, clock.nowMs() + SPAWN_START_WAIT_LIMIT_MS, { id: childId, name: childName, integrationBranch });
    return outcome.ok ? DONE : refused(outcome.status, `did not start it: ${outcome.error}`);
  }

  async function spawnForHome(caller: ChildCaller, request: MachineSpawnRequest): Promise<ChildReply> {
    const { childId, parent, work } = request;
    if (heldByChildId.has(childId) || listAllSessions().some(({ id }) => id === childId || id === parent.id)) return refused(409, 'already runs a session with this id');
    const unusableAgent = agentRefusal(work.agent);
    if (unusableAgent !== null) return refused(400, unusableAgent);
    if (heldByChildId.size >= CHILD_MESSAGE_LIMITS.listedChildren) return refused(429, 'already holds as many spawned sessions as it can list');
    const held: HeldChild = { ...caller, childId, parent: null, phase: 'held', relayed: NOTHING_RELAYED, isWorktreeKept: false };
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

  function heldChannelOf({ deviceId }: ChildCaller, childId: string): { held: HeldChild; channel: AgentChannel | null } | null {
    const held = heldByChildId.get(childId);
    if (held === undefined || held.deviceId !== deviceId) return null;
    return { held, channel: channelsByChildId.get(childId) ?? null };
  }

  const NOT_HELD = refused(404, 'does not run this session');

  return {
    startReplay,
    spawn: spawnForHome,
    send: (caller: ChildCaller, childId: string, { text }: ChildVerbRequestOf<'send'>): ChildReply => {
      const found = heldChannelOf(caller, childId);
      return found === null || found.channel === null ? NOT_HELD : replyOf(sendToLiveChild(found.channel, text));
    },
    answer: (caller: ChildCaller, childId: string, request: ChildVerbRequestOf<'answer'>): ChildReply => {
      const found = heldChannelOf(caller, childId);
      return found === null || found.channel === null ? NOT_HELD : replyOf(answerChild(found.channel, request));
    },
    close: async (caller: ChildCaller, childId: string, { discard, cause }: ChildVerbRequestOf<'close'>): Promise<ChildReply> => {
      const found = heldChannelOf(caller, childId);
      if (found === null) return NOT_HELD;
      if (cause === 'parent-ended') {
        endForHome(found.held);
        return DONE;
      }
      return found.channel === null ? NOT_HELD : replyOf(await closeChild(found.channel, discard));
    },
  };
}

type HomeChildren = ReturnType<typeof createHomeChildren>;

export { createHomeChildren };
export type { ChildCaller, HomeChildren };
