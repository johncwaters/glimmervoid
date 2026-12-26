import crypto from 'node:crypto';

import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import { CHILD_MESSAGE_LIMITS, MACHINE_CHILDREN_ROUTE, MachineSpawnRequest } from '../../shared/contracts/machines.ts';
import type { MachineView } from '../../shared/contracts/machines.ts';
import type { AgentSpawnRequest } from '../../shared/contracts/session.ts';
import { deriveChildSessionName } from '../core/agent-api-core.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import { lineForMachine, newsProgressAt } from '../core/placed-child-core.ts';
import { runGit } from '../git/git-exec.ts';
import { repositoryKeyOfFolder } from '../git/repository-projects.ts';
import type { ChildAnswer as MachineAnswer } from '../machines/child-machines.ts';
import { linkedMachineStateOf } from '../machines/core/machine-link-core.ts';
import { canWake } from '../machines/core/machine-power-core.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { namesTakenUnder } from './agent-spawn.ts';
import type { AgentSpawner, SpawnOutcome } from './agent-spawn.ts';
import { machineError, relayedStatusOf } from './machine-refusals.ts';
import type { PlacementChannels } from './placement-channel.ts';
import type { PlacementNews } from './placement-news.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

const SPAWN_ANSWER_TIMEOUT_MS = 45_000;
const UNPUSHED_CHECK_TIMEOUT_MS = 5000;
const NAME_SUFFIX_ROOM_CHARS = 20;
const NAME_BASE_CHARS = CHILD_MESSAGE_LIMITS.nameChars - NAME_SUFFIX_ROOM_CHARS;
const REFUSED_OPTIONS = {
  resume: 'resume cannot be used with machine: the conversation is a file on this machine, and the other one does not have it',
  chrome: 'chrome cannot be used with machine: the browser it drives is the one on this machine',
} as const;

function findMachine(views: readonly MachineView[], machineName: string, mayBeWoken: (view: MachineView) => boolean): { ok: true; view: MachineView } | { ok: false; error: string } {
  if (views.length === 0) return { ok: false, error: 'no machine is linked to this Glimmervoid, so leave machine out to spawn here' };
  const wantedName = machineName.toLowerCase();
  const view = views.find(({ entry }) => entry.name.toLowerCase() === wantedName) ?? views.find(({ entry }) => entry.id === wantedName);
  if (view === undefined) return { ok: false, error: `no machine named ${machineName} is linked; linked machines are ${views.map(({ entry }) => entry.name).join(', ')}` };
  const state = linkedMachineStateOf(view);
  if (state === 'connected' || mayBeWoken(view)) return { ok: true, view };
  if (state === 'needs-update') return { ok: false, error: `${view.entry.name} cannot take a session: it and this machine run Glimmervoid versions that do not match, so the older one needs an update` };
  return { ok: false, error: `${view.entry.name} is away (${state}), so nothing was spawned; pick a connected one from machines, or spawn here` };
}

async function readUnpushedNote(parent: Session, childName: string): Promise<string | undefined> {
  const counted = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], { cwd: parent.effectiveCwd(), timeoutMs: UNPUSHED_CHECK_TIMEOUT_MS });
  const unpushedCount = counted.ok ? Number(counted.out.trim()) : 0;
  if (!(unpushedCount > 0)) return undefined;
  return `${unpushedCount} ${unpushedCount === 1 ? 'commit' : 'commits'} of this session ${unpushedCount === 1 ? 'is' : 'are'} not on origin, so ${childName} cannot see ${unpushedCount === 1 ? 'it' : 'them'}`;
}

function openPlacement(store: PlacementStore, parent: Session, view: MachineView, request: AgentSpawnRequest, sessionNames: readonly string[]): Placement {
  const existingNames = [...sessionNames, ...[...store.placementByChildId.values()].map(({ childName }) => childName)];
  return store.hold({
    childId: `${AGENT_LANE_TAG}-${crypto.randomUUID()}`,
    childName: lineForMachine(deriveChildSessionName({ requestedName: request.name === undefined ? undefined : lineForMachine(request.name, NAME_BASE_CHARS), brief: request.prompt, parentName: lineForMachine(parent.name, NAME_BASE_CHARS) }, existingNames), CHILD_MESSAGE_LIMITS.nameChars),
    agentId: request.agent ?? parent.agentId,
    machineId: view.entry.id,
    machineName: view.entry.name,
  }, parent, 'asking', newsProgressAt(clock.nowMs()));
}

function hasStopped({ phase, parent }: Placement): boolean {
  return phase === 'ended' || parent._destroyed;
}

function spawnRequestOf(integrationBranch: string | null, { childId, childName, agentId, parent }: Placement, repositoryKey: string, request: AgentSpawnRequest): MachineSpawnRequest {
  const { name: _name, machine: _machine, resume: _resume, chrome: _chrome, ...work } = request;
  return {
    childId, childName, repositoryKey,
    parent: { id: parent.id, name: lineForMachine(parent.name, CHILD_MESSAGE_LIMITS.nameChars), skipsPermissions: parent.dangerouslySkipPermissions, saneYolo: parent.saneYolo },
    integrationBranch,
    work: { ...work, agent: agentId },
  };
}

function describeUnsendable(body: MachineSpawnRequest): string | null {
  const [problem] = MachineSpawnRequest.safeParse(body).error?.issues ?? [];
  return problem === undefined ? null : `${problem.path.join('.')} ${problem.message}`;
}

async function refuseUnlessUp(machines: AgentApiRuntime['machines'], refuseByBudget: AgentSpawner['refuseByBudget'], parent: Session, { entry, state }: MachineView): Promise<SpawnOutcome | null> {
  if (state === 'connected') return null;
  const budgetRefusal = await refuseByBudget(parent);
  if (budgetRefusal) return budgetRefusal;
  const wakeProblem = await machines?.ensureUp(entry.id) ?? null;
  if (wakeProblem !== null) return { ok: false, status: 503, error: `${entry.name} did not wake: ${wakeProblem}, so nothing was spawned` };
  const found = findMachine(machines?.views() ?? [], entry.id, () => false);
  return found.ok ? null : { ok: false, status: 409, error: found.error };
}

async function refuseUnlessRecordable({ record, saveRecord }: PlacementStore): Promise<SpawnOutcome | null> {
  saveRecord();
  await record.idle();
  const saveRefusal = record.saveRefusal();
  return saveRefusal === null ? null : { ok: false, status: 503, error: `nothing was spawned, because a restart now would lose track of it: ${saveRefusal}` };
}

function createPlacementSpawner({ channelsByChildId, config, listAllSessions, machines, repoClones }: AgentApiRuntime, { openChannelOf }: PlacementChannels, { refuseByBudget }: AgentSpawner, store: PlacementStore, { takeNews }: PlacementNews) {
  const { closeOnMachine, endPlacement, forgetPlacement, owedCloses, viewOf } = store;

  async function confirmPlacement(placement: Placement): Promise<SpawnOutcome | null> {
    openChannelOf(placement);
    for (const frame of placement.earlyFrames.splice(0)) takeNews(placement.machineId, frame);
    const recordRefusal = await refuseUnlessRecordable(store);
    if (recordRefusal === null) return null;
    endPlacement(placement);
    closeOnMachine(placement);
    return recordRefusal;
  }

  async function askToSpawn(placement: Placement, body: MachineSpawnRequest): Promise<SpawnOutcome> {
    const { childId, childName, machineId, machineName, parent } = placement;
    const unsendableReason = describeUnsendable(body);
    if (unsendableReason !== null) {
      forgetPlacement(placement);
      return { ok: false, status: 400, error: `${machineName} cannot be sent this: ${unsendableReason}` };
    }
    const answer: MachineAnswer = await machines?.ask(machineId, MACHINE_CHILDREN_ROUTE, body, SPAWN_ANSWER_TIMEOUT_MS) ?? { kind: 'unanswered' };
    if (answer.kind === 'unanswered') {
      forgetPlacement(placement);
      owedCloses.owe(machineId, childId);
      return { ok: false, status: 503, error: `${machineName} did not answer, so nothing was spawned; if it did start the session, Glimmervoid closes it once the machine answers again` };
    }
    if (!answer.reply.ok) {
      forgetPlacement(placement);
      return { ok: false, status: relayedStatusOf(answer.status), error: machineError(machineName, answer.reply.error) };
    }
    if (hasStopped(placement) || viewOf(machineId) === undefined) {
      forgetPlacement(placement);
      owedCloses.owe(machineId, childId);
      return { ok: false, status: 409, error: `this session or ${machineName}'s link ended before its child could start, so nothing was spawned` };
    }
    const recordRefusal = await confirmPlacement(placement);
    if (recordRefusal) return recordRefusal;
    const unpushedNote = await readUnpushedNote(parent, childName);
    return { ok: true, sessionId: childId, name: childName, ...(unpushedNote === undefined ? {} : { unpushedNote }) };
  }

  async function place(parent: Session, request: AgentSpawnRequest, machineName: string): Promise<SpawnOutcome> {
    if (request.resume !== undefined) return { ok: false, status: 400, error: REFUSED_OPTIONS.resume };
    if (request.chrome === true) return { ok: false, status: 400, error: REFUSED_OPTIONS.chrome };
    const found = findMachine(machines?.views() ?? [], machineName, canWake);
    if (!found.ok) return { ok: false, status: 409, error: found.error };
    const repositoryKey = repoClones === null ? null : await repositoryKeyOfFolder(parent.path, (projectPath) => repoClones.originUrl({ projectPath }));
    if (repositoryKey === null) return { ok: false, status: 409, error: `this session's folder is not a repository with a GitHub origin, so ${found.view.entry.name} cannot find its own copy; leave machine out to spawn here` };
    const recordRefusal = await refuseUnlessRecordable(store);
    if (recordRefusal) return recordRefusal;
    const awayRefusal = await refuseUnlessUp(machines, refuseByBudget, parent, found.view);
    if (awayRefusal) return awayRefusal;
    const budgetRefusal = await refuseByBudget(parent);
    if (budgetRefusal) return budgetRefusal;
    if (parent._destroyed) return { ok: false, status: 409, error: 'this session ended before its child could start, so nothing was spawned' };
    const placement = openPlacement(store, parent, found.view, request, namesTakenUnder({ channelsByChildId, listAllSessions }, parent.id));
    try {
      return await askToSpawn(placement, spawnRequestOf(configuredIntegrationBranch(config) || null, placement, repositoryKey, request));
    } finally {
      parent.finishAgentSpawn();
    }
  }

  return { place };
}

export { createPlacementSpawner };
