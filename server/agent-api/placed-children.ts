import type { AgentBoardRow } from '../../shared/contracts/session.ts';
import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import type { ChildVerbRequestOf } from '../../shared/contracts/machines.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { linkedMachineStateOf } from '../machines/core/machine-link-core.ts';
import { canWake } from '../machines/core/machine-power-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { AgentSpawner } from './agent-spawn.ts';
import type { ChildChannels } from './child-channels.ts';
import { closedButUnsaved, refusal } from './child-requests.ts';
import type { ChildAnswer } from './child-requests.ts';
import { machineError, relayedStatusOf } from './machine-refusals.ts';
import { createPlacementAdoption } from './placement-adoption.ts';
import { createPlacementChannels } from './placement-channel.ts';
import { createPlacementNews } from './placement-news.ts';
import { createPlacementSpawner } from './placement-spawn.ts';
import { createPlacementStore } from './placement-store.ts';
import type { PlacementStore } from './placement-store.ts';

type PlacedOutcome<Verb extends 'send' | 'answer' | 'close'> = Promise<AgentReplyOf<Verb>>;

function createPlacementListing({ machines }: AgentApiRuntime, { placementByChildId, sessionOf }: PlacementStore) {
  function liveRows(): AgentBoardRow[] {
    return [...placementByChildId.values()].filter(({ phase, holder }) => phase === 'placed' && holder !== 'closing').map((placement) => {
      const { childId, childName, agentId, machineName } = placement;
      const session = sessionOf(placement);
      return { id: childId, name: session?.name ?? childName, agent: agentId, ephemeral: true, machine: machineName, state: session?.state ?? 'UNKNOWN' };
    });
  }

  function machinesReply(): AgentReplyOf<'machines'> {
    const views = machines?.views() ?? [];
    const wakeableNames = views.filter(canWake).map(({ entry }) => entry.name);
    const rows = views.map((view) => {
      const state = linkedMachineStateOf(view);
      const connectedInfo = state === 'connected' ? view.info : null;
      return { name: view.entry.name, state, liveSessionCount: connectedInfo?.liveSessionCount ?? null, memoryAvailableMb: connectedInfo?.memoryAvailableMb ?? null };
    });
    const note = rows.length === 0 ? 'no machine is linked to this Glimmervoid' : `spawn takes one of these names as machine while its state is connected${wakeableNames.length === 0 ? '' : `; it first turns on ${wakeableNames.join(', ')}, which can take minutes`}`;
    return { status: 200, body: { ok: true, machines: rows, note } };
  }

  return { liveRows, machinesReply };
}

function createPlacedChildren(runtime: AgentApiRuntime, channels: ChildChannels, spawner: AgentSpawner) {
  const store = createPlacementStore(runtime);
  const { askAboutChild, isConnected, noteProgress, placementByChildId, record } = store;
  const news = createPlacementNews(runtime, channels, store);
  runtime.machines?.events.on('removed', (machineId) => { runtime.remoteEgress?.revokeByMachine(machineId); });
  const placementChannels = createPlacementChannels(channels, store);
  const { place } = createPlacementSpawner(runtime, placementChannels, spawner, store, news);
  const { adoptStoredPlacements } = createPlacementAdoption(runtime, store, placementChannels, news, channels.post);

  async function forward<Verb extends 'send' | 'answer' | 'close'>({ childId, childName }: AgentChannel, verb: Verb, body: ChildVerbRequestOf<Verb>, endedText: string): Promise<{ ok: true } | { ok: false; refusal: AgentRefusalReply }> {
    const placement = placementByChildId.get(childId);
    if (placement === undefined || placement.phase !== 'placed') return { ok: false, refusal: refusal(409, `${childName} ${endedText}`) };
    const { machineId, machineName } = placement;
    const wakeProblem = isConnected(machineId) ? null : await runtime.machines?.ensureUp(machineId) ?? null;
    if (wakeProblem !== null) return { ok: false, refusal: refusal(503, `${machineName}, which runs ${childName}, did not wake: ${wakeProblem}. Nothing was sent.`) };
    if (!isConnected(machineId)) return { ok: false, refusal: refusal(503, `${machineName}, which runs ${childName}, is away; try again once machines shows it connected`) };
    const answer = await askAboutChild(machineId, childId, verb, body);
    if (answer.kind === 'unanswered') return { ok: false, refusal: refusal(503, `${machineName} did not answer, so the ${verb} may not have reached ${childName}`) };
    return answer.reply.ok ? { ok: true } : { ok: false, refusal: refusal(relayedStatusOf(answer.status), machineError(machineName, answer.reply.error)) };
  }

  async function send(channel: AgentChannel, text: string): PlacedOutcome<'send'> {
    if (text.length > CHILD_MESSAGE_LIMITS.textChars) return refusal(400, `a message to a session on another machine takes at most ${CHILD_MESSAGE_LIMITS.textChars} characters, so nothing was sent; push the text in a file and name it`);
    const sent = await forward(channel, 'send', { text }, 'has ended, so nothing was sent');
    return sent.ok ? { status: 200, body: { ok: true } } : sent.refusal;
  }

  async function answer(channel: AgentChannel, request: ChildAnswer): PlacedOutcome<'answer'> {
    const body = 'toOperator' in request ? { ask: request.ask, toOperator: request.toOperator } : { ask: request.ask, answers: request.answers };
    const answered = await forward(channel, 'answer', body, 'has already ended');
    return answered.ok ? { status: 200, body: { ok: true } } : answered.refusal;
  }

  async function noteClosedByParent(childId: string): Promise<string | null> {
    runtime.remoteEgress?.revokeByChild(childId);
    const placement = placementByChildId.get(childId);
    if (placement === undefined || placement.holder === 'nobody') return null;
    placement.holder = 'closing';
    noteProgress(placement);
    await record.idle();
    return record.saveRefusal();
  }

  async function close(channel: AgentChannel, discard: boolean): PlacedOutcome<'close'> {
    runtime.remoteEgress?.revokeByChild(channel.childId);
    const closed = await forward(channel, 'close', { discard, cause: 'parent-closed' }, 'has already ended');
    if (!closed.ok) return closed.refusal;
    channels.quietNewsOf(channel.childId);
    const saveProblem = await noteClosedByParent(channel.childId);
    return saveProblem === null ? { status: 200, body: { ok: true, closed: channel.childId } } : closedButUnsaved(channel.childName, saveProblem);
  }

  return { ...createPlacementListing(runtime, store), adoptStoredPlacements, savedPlacementsSettled: record.settle, answer, close, isPlaced: (childId: string): boolean => placementByChildId.has(childId), place, send };
}

type PlacedChildren = ReturnType<typeof createPlacedChildren>;

export { createPlacedChildren };
export type { PlacedChildren };
