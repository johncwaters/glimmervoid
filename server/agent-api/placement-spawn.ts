import crypto from 'node:crypto';

import { canRunUnderAccount, getAdapter } from '../../session/adapters/index.ts';
import { resolveSpawnedSessionAccount } from '../../session/core/agent-account-core.ts';
import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import { CHILD_MESSAGE_LIMITS, MACHINE_CHILDREN_ROUTE, MachineSpawnRequest, OUTPUT_CONTRACT_MIN_PROTOCOL, WIP_SYNC_MIN_PROTOCOL } from '../../shared/contracts/machines.ts';
import type { MachineEgressGrant, MachineView, MachineWipSync } from '../../shared/contracts/machines.ts';
import type { AgentSpawnRequest } from '../../shared/contracts/session.ts';
import type { GlimmervoidConfig } from '../config-store.ts';
import { deriveChildSessionName } from '../core/agent-api-core.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import { storedOutputContractOf } from '../core/output-contract-core.ts';
import { lineForMachine, newsProgressAt } from '../core/placed-child-core.ts';
import { formatWipExcludedSecretNote, formatWipSkippedNote } from '../git/core/worktree-sync-core.ts';
import { runGit } from '../git/git-exec.ts';
import { captureWipBundle } from '../git/worktree-sync.ts';
import { repositoryKeyOfFolder } from '../git/repository-projects.ts';
import type { ChildAnswer as MachineAnswer } from '../machines/child-machines.ts';
import { linkedMachineStateOf, negotiatedProtocolOf, protocolRangeOf } from '../machines/core/machine-link-core.ts';
import { canWake } from '../machines/core/machine-power-core.ts';
import { isEgressAgentId, peerSupportsHomeEgress, resolveRemoteEgressMode } from '../sandbox/core/remote-egress-core.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { namesTakenUnder, unrecordableSpawn } from './agent-spawn.ts';
import type { AgentSpawner, SpawnOutcome } from './agent-spawn.ts';
import { machineError, relayedStatusOf } from './machine-refusals.ts';
import type { PlacementChannels } from './placement-channel.ts';
import type { PlacementNews } from './placement-news.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

const SPAWN_ANSWER_TIMEOUT_MS = 6 * 60_000;
const UNPUSHED_CHECK_TIMEOUT_MS = 5000;
const WIP_SYNC_UPLOAD_TIMEOUT_MS = 30_000;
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

interface SyncedPlacementWip {
  wipSync?: MachineWipSync;
  syncNote?: string;
}

async function readUnpushedNote(parent: Session, childName: string): Promise<string | undefined> {
  const counted = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], { cwd: parent.effectiveCwd(), timeoutMs: UNPUSHED_CHECK_TIMEOUT_MS });
  const unpushedCount = counted.ok ? Number(counted.out.trim()) : 0;
  if (!(unpushedCount > 0)) return undefined;
  return `${unpushedCount} ${unpushedCount === 1 ? 'commit' : 'commits'} of this session ${unpushedCount === 1 ? 'is' : 'are'} not on origin, so ${childName} cannot see ${unpushedCount === 1 ? 'it' : 'them'}`;
}

async function prepareAndUploadWipSync(
  machines: AgentApiRuntime['machines'],
  placement: Placement,
  logger: Pick<Console, 'warn'>,
): Promise<SyncedPlacementWip> {
  const { childId, childName, machineId, machineName, parent } = placement;
  const captured = await captureWipBundle({ cwd: parent.effectiveCwd(), childId, logger });
  if (captured.kind === 'clean') {
    return captured.excludedCount > 0 ? { syncNote: formatWipExcludedSecretNote(childName, captured.excludedCount) } : {};
  }
  if (captured.kind === 'skipped') return { syncNote: formatWipSkippedNote(childName, captured.reason) };
  try {
    const uploaded = await machines?.uploadBundle(machineId, childId, captured.bundle.bundlePath, captured.bundle.sizeBytes, WIP_SYNC_UPLOAD_TIMEOUT_MS) ?? { kind: 'unanswered' };
    if (uploaded.kind === 'unanswered') return { syncNote: formatWipSkippedNote(childName, `${machineName} did not accept the WIP sync upload`) };
    if (!uploaded.reply.ok) return { syncNote: formatWipSkippedNote(childName, `${machineName} refused WIP sync: ${uploaded.reply.error}`) };
    const wipSync: MachineWipSync = { parentHeadSha: captured.bundle.parentHeadSha, dirtySnapshotSha: captured.bundle.dirtySnapshotSha };
    const syncNote = captured.bundle.excludedCount > 0 ? formatWipExcludedSecretNote(childName, captured.bundle.excludedCount) : undefined;
    return { wipSync, ...(syncNote === undefined ? {} : { syncNote }) };
  } finally {
    await captured.bundle.cleanup();
  }
}

interface OpenPlacementInput {
  store: PlacementStore;
  machines: AgentApiRuntime['machines'];
  parent: Session;
  view: MachineView;
  request: AgentSpawnRequest;
  sessionNames: readonly string[];
}

function openPlacement({ store, machines, parent, view, request, sessionNames }: OpenPlacementInput): Placement {
  const existingNames = [...sessionNames, ...[...store.placementByChildId.values()].map(({ childName }) => childName)];
  const isHand = view.entry.url === null;
  const handDeviceId = isHand ? machines?.handDeviceIdOf?.(view.entry.id) ?? undefined : undefined;
  return store.hold({
    childId: `${AGENT_LANE_TAG}-${crypto.randomUUID()}`,
    childName: lineForMachine(deriveChildSessionName({ requestedName: request.name === undefined ? undefined : lineForMachine(request.name, NAME_BASE_CHARS), brief: request.prompt, parentName: lineForMachine(parent.configuredName, NAME_BASE_CHARS) }, existingNames), CHILD_MESSAGE_LIMITS.nameChars),
    agentId: request.agent ?? parent.agentId,
    machineId: view.entry.id,
    machineName: view.entry.name,
    ...(isHand ? { linkKind: 'hand' as const } : {}),
    ...(handDeviceId === undefined ? {} : { handDeviceId }),
  }, parent, 'asking', newsProgressAt(clock.nowMs()));
}

function hasStopped({ phase, parent }: Placement): boolean {
  return phase === 'ended' || parent._destroyed;
}

function spawnRequestOf(integrationBranch: string | null, { childId, childName, agentId, parent }: Placement, repositoryKey: string, request: AgentSpawnRequest, egressGrant?: MachineEgressGrant): MachineSpawnRequest {
  const { name: _name, machine: _machine, resume: _resume, chrome: _chrome, outputContract, egress: _egress, account, ...restWork } = request;
  const wireOutputContract = storedOutputContractOf(outputContract);
  const work = egressGrant === undefined && account !== undefined ? { ...restWork, account, agent: agentId } : { ...restWork, agent: agentId };
  return {
    childId, childName, repositoryKey,
    parent: { id: parent.id, name: lineForMachine(parent.configuredName, CHILD_MESSAGE_LIMITS.nameChars), skipsPermissions: parent.dangerouslySkipPermissions, saneYolo: parent.saneYolo },
    integrationBranch,
    work,
    ...(wireOutputContract === undefined ? {} : { outputContract: wireOutputContract }),
    ...(egressGrant === undefined ? {} : { egressGrant }),
  };
}

function resolveHomeAccountFolder(config: GlimmervoidConfig, parent: Session, agentId: string, requestedLabel: string | undefined): { ok: true; folder: string | null } | { ok: false; error: string } {
  const resolved = resolveSpawnedSessionAccount({
    accounts: config.agentAccounts ?? [],
    defaults: config.agentAccountDefaults ?? {},
    parentAgentId: parent.agentId,
    parentAccountId: parent.accountId,
    childAgentId: agentId,
    canChildRunUnderAccount: canRunUnderAccount(getAdapter(agentId)),
    requestedLabel,
    localLoginLabels: config.agentLocalAccountLabels ?? {},
  });
  if ('refusal' in resolved) return { ok: false, error: resolved.refusal };
  const folder = config.agentAccounts?.find((account) => account.id === resolved.accountId)?.folder ?? null;
  return { ok: true, folder };
}

function selectedEgressMode(
  runtime: Pick<AgentApiRuntime, 'machines' | 'remoteEgress' | 'egressBaseUrl'>,
  placement: Placement,
  view: MachineView,
  requestedEgress: AgentSpawnRequest['egress'],
): { mode: 'machine' | 'home'; egressBaseUrl: string | undefined; peerSupported: boolean; isDialedHand: boolean } {
  const isDialedHand = view.entry.url === null;
  const egressBaseUrl = isDialedHand ? undefined : (runtime.egressBaseUrl?.() ?? undefined);
  const handLocalAgents = view.localLoginAgents ?? runtime.machines?.handLocalLoginAgentsOf?.(view.entry.id) ?? null;
  const peerSupported = peerSupportsHomeEgress(negotiatedProtocolOf(view.info, protocolRangeOf(view)));
  const hasOrigin = isDialedHand || egressBaseUrl !== undefined;
  const hasHomeEgressCapability = peerSupported && runtime.remoteEgress !== null && hasOrigin && isEgressAgentId(placement.agentId);
  const mode = resolveRemoteEgressMode({ requestedEgress, isDialedHand, handLocalAgents, agentId: placement.agentId, hasHomeEgressCapability });
  return { mode, egressBaseUrl, peerSupported, isDialedHand };
}

async function preparePlacementEgress(
  runtime: Pick<AgentApiRuntime, 'config' | 'machines' | 'remoteEgress' | 'egressBaseUrl'>,
  placement: Placement,
  view: MachineView,
  request: AgentSpawnRequest,
): Promise<{ ok: true; grant?: MachineEgressGrant } | { ok: false; status: number; error: string }> {
  const { mode, egressBaseUrl, peerSupported, isDialedHand } = selectedEgressMode(runtime, placement, view, request.egress);
  if (mode === 'machine') return { ok: true };
  if (!peerSupported) return { ok: false, status: 409, error: `${view.entry.name} runs an older Glimmervoid protocol that does not support home subscription egress; update ${view.entry.name} first` };
  if (!isEgressAgentId(placement.agentId)) return { ok: false, status: 400, error: `${placement.agentId} does not support home subscription egress` };
  if (runtime.remoteEgress === null || (!isDialedHand && egressBaseUrl === undefined)) {
    return { ok: false, status: 409, error: 'home subscription egress needs a reachable home remote URL (set remote.publicHost and enable the remote listener)' };
  }
  const accountFolder = resolveHomeAccountFolder(runtime.config, placement.parent, placement.agentId, request.account);
  if (!accountFolder.ok) return { ok: false, status: 400, error: accountFolder.error };
  const issued = await runtime.remoteEgress.issueGrant({
    childId: placement.childId,
    machineId: placement.machineId,
    deviceId: runtime.machines?.handDeviceIdOf?.(placement.machineId) ?? null,
    agent: placement.agentId,
    accountFolder: accountFolder.folder,
    ...(egressBaseUrl === undefined ? {} : { egressBaseUrl }),
  });
  if (issued.ok) return { ok: true, grant: issued.grant };
  return request.egress === undefined ? { ok: true } : issued;
}

async function buildPlacementBody(
  runtime: Pick<AgentApiRuntime, 'config' | 'machines' | 'remoteEgress' | 'egressBaseUrl'>,
  placement: Placement,
  view: MachineView,
  repositoryKey: string,
  request: AgentSpawnRequest,
): Promise<{ ok: true; body: MachineSpawnRequest } | { ok: false; status: number; error: string }> {
  const egress = await preparePlacementEgress(runtime, placement, view, request);
  if (!egress.ok) return egress;
  const body = spawnRequestOf(configuredIntegrationBranch(runtime.config) || null, placement, repositoryKey, request, egress.grant);
  const unsendableReason = describeUnsendable(body);
  if (unsendableReason !== null) return { ok: false, status: 400, error: `${placement.machineName} cannot be sent this: ${unsendableReason}` };
  return { ok: true, body };
}

function describeUnsendable(body: MachineSpawnRequest): string | null {
  const [problem] = MachineSpawnRequest.safeParse(body).error?.issues ?? [];
  return problem === undefined ? null : `${problem.path.join('.')} ${problem.message}`;
}

function refuseOutputContractIfOlder(view: MachineView, request: AgentSpawnRequest): SpawnOutcome | null {
  if (request.outputContract === undefined) return null;
  const negotiated = negotiatedProtocolOf(view.info, protocolRangeOf(view));
  if (negotiated !== null && negotiated >= OUTPUT_CONTRACT_MIN_PROTOCOL) return null;
  return { ok: false, status: 409, error: `${view.entry.name} runs link protocol ${view.info?.protocol ?? 'unknown'} and needs an update to protocol ${OUTPUT_CONTRACT_MIN_PROTOCOL} to enforce outputContract` };
}

async function refuseUnlessUp({ machines, refuseByBudget, viewOf, parent, view, request }: {
  machines: AgentApiRuntime['machines']; refuseByBudget: AgentSpawner['refuseByBudget']; viewOf: PlacementStore['viewOf'];
  parent: Session; view: MachineView; request: AgentSpawnRequest;
}): Promise<SpawnOutcome | null> {
  if (view.state !== 'connected') {
    const budgetRefusal = await refuseByBudget(parent);
    if (budgetRefusal) return budgetRefusal;
    const wakeProblem = await machines?.ensureUp(view.entry.id) ?? null;
    if (wakeProblem !== null) return { ok: false, status: 503, error: `${view.entry.name} did not wake: ${wakeProblem}, so nothing was spawned` };
    const found = findMachine(machines?.views() ?? [], view.entry.id, () => false);
    if (!found.ok) return { ok: false, status: 409, error: found.error };
  }
  return refuseOutputContractIfOlder(viewOf(view.entry.id) ?? view, request);
}

async function refuseUnlessRecordable({ record, saveRecord }: PlacementStore): Promise<SpawnOutcome | null> {
  saveRecord();
  await record.idle();
  const saveRefusal = record.saveRefusal();
  return saveRefusal === null ? null : unrecordableSpawn(saveRefusal);
}

function createPlacementSpawner(runtime: AgentApiRuntime, { openChannelOf }: PlacementChannels, { refuseByBudget }: AgentSpawner, store: PlacementStore, { takeNews }: PlacementNews) {
  const { channelsByChildId, listAllSessions, machines, repoClones, logger } = runtime;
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

  async function askToSpawn(placement: Placement, view: MachineView, repositoryKey: string, request: AgentSpawnRequest): Promise<SpawnOutcome> {
    const { childId, childName, machineId, machineName } = placement;
    const baseBody = spawnRequestOf(configuredIntegrationBranch(runtime.config) || null, placement, repositoryKey, request);
    const unsendableBase = describeUnsendable(baseBody);
    if (unsendableBase !== null) { forgetPlacement(placement); return { ok: false, status: 400, error: `${machineName} cannot be sent this: ${unsendableBase}` }; }
    const currentView = viewOf(machineId) ?? view;
    const negotiatedProtocol = negotiatedProtocolOf(currentView.info, protocolRangeOf(currentView));
    const supportsWipSync = negotiatedProtocol !== null && negotiatedProtocol >= WIP_SYNC_MIN_PROTOCOL;
    try {
      const synced: SyncedPlacementWip = supportsWipSync
        ? await prepareAndUploadWipSync(machines, placement, logger)
        : { syncNote: await readUnpushedNote(placement.parent, childName) };
      if (hasStopped(placement)) { forgetPlacement(placement); return { ok: false, status: 409, error: 'this session ended before its child could start, so nothing was spawned' }; }
      const built = await buildPlacementBody(runtime, placement, viewOf(machineId) ?? currentView, repositoryKey, request);
      if (!built.ok) { forgetPlacement(placement); return built; }
      if (built.body.egressGrant !== undefined) placement.isHomeEgress = true;
      if (hasStopped(placement)) { forgetPlacement(placement); return { ok: false, status: 409, error: 'this session ended before its child could start, so nothing was spawned' }; }
      const body = synced.wipSync === undefined ? built.body : { ...built.body, wipSync: synced.wipSync };
      const answer: MachineAnswer = await machines?.ask(machineId, MACHINE_CHILDREN_ROUTE, body, SPAWN_ANSWER_TIMEOUT_MS) ?? { kind: 'unanswered' };
      if (answer.kind === 'unanswered') { forgetPlacement(placement); owedCloses.owe(machineId, childId); return { ok: false, status: 503, error: `${machineName} did not answer, so nothing was spawned; if it did start the session, Glimmervoid closes it once the machine answers again` }; }
      if (!answer.reply.ok) { forgetPlacement(placement); return { ok: false, status: relayedStatusOf(answer.status), error: machineError(machineName, answer.reply.error) }; }
      if (hasStopped(placement) || viewOf(machineId) === undefined) { forgetPlacement(placement); owedCloses.owe(machineId, childId); return { ok: false, status: 409, error: `this session or ${machineName}'s link ended before its child could start, so nothing was spawned` }; }
      const recordRefusal = await confirmPlacement(placement);
      if (recordRefusal) return recordRefusal;
      const unpushedNote = [synced.syncNote, answer.reply.warning ? `${machineName}: ${answer.reply.warning}` : undefined].filter(Boolean).join('. ') || undefined;
      return { ok: true, sessionId: childId, name: childName, ...(unpushedNote === undefined ? {} : { unpushedNote }) };
    } catch (spawnError) {
      forgetPlacement(placement);
      throw spawnError;
    }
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
    const awayRefusal = await refuseUnlessUp({ machines, refuseByBudget, viewOf, parent, view: found.view, request });
    if (awayRefusal) return awayRefusal;
    const budgetRefusal = await refuseByBudget(parent);
    if (budgetRefusal) return budgetRefusal;
    if (parent._destroyed) return { ok: false, status: 409, error: 'this session ended before its child could start, so nothing was spawned' };
    const placement = openPlacement({ store, machines, parent, view: found.view, request, sessionNames: namesTakenUnder({ channelsByChildId, listAllSessions }, parent.id) });
    try {
      return await askToSpawn(placement, found.view, repositoryKey, request);
    } finally {
      parent.finishAgentSpawn();
    }
  }

  return { place };
}

export { createPlacementSpawner };
