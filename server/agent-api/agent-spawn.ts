import crypto from 'node:crypto';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import { canRunUnderAccount, getAdapter, isKnownAgentId } from '../../session/adapters/index.ts';
import { readGlobalSettingAtLaunch } from '../../session/agent-home.ts';
import { resolveSpawnedSessionAccount } from '../../session/core/agent-account-core.ts';
import { projectSessionCard } from '../../session/core/snapshot-projection.ts';
import type { StoredOutputContract } from '../../shared/contracts/spawned-children.ts';
import type { AgentSpawnRequest } from '../../shared/contracts/session.ts';
import type { AgentSetup } from '../../shared/contracts/agent-models.ts';
import { choiceSelection } from '../../shared/agent-models-core.ts';
import type { ProjectEntry } from '../config-store.ts';
import { decideSpawnAllowance, deriveChildSessionName } from '../core/agent-api-core.ts';
import { storedOutputContractOf } from '../core/output-contract-core.ts';
import { RESTARTABLE_STATES } from '../../shared/states.ts';
import { conversationHolderRefusal, conversationResumeRefusal } from '../session/conversation-resume.ts';
import { errorMessage } from '../../shared/text.ts';
import { isQueueAdmissionTimeout } from '../spawn-gate.ts';
import { clock } from '../../shared/clock.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { checkOutThenStart, describeStoppedStart, SPAWN_FAILED_MESSAGE } from './child-start.ts';
import type { AttachmentFor } from './child-attachment.ts';
import { type ChildParent, isHomeParent } from './home-parent.ts';

interface ChosenByHome {
  id: string;
  name: string;
  integrationBranch: string | null;
  outputContract?: StoredOutputContract;
  gitWorkspace?: GitWorkspace;
  spawnEnv?: Record<string, string | undefined>;
  onDispose?: () => void;
  isHomeEgress?: boolean;
}

function resolvedOutputContractOf(request: AgentSpawnRequest, chosenByHome?: ChosenByHome | null): StoredOutputContract | undefined {
  return chosenByHome?.outputContract ?? storedOutputContractOf(request.outputContract);
}

function resolveChildAccountForSpawn(config: AgentApiRuntime['config'], parent: ChildParent, agentId: string, request: AgentSpawnRequest, chosenByHome: ChosenByHome | null) {
  if (chosenByHome?.isHomeEgress === true) return { accountId: null };
  return resolveSpawnedSessionAccount({
    accounts: config.agentAccounts ?? [],
    defaults: config.agentAccountDefaults ?? {},
    parentAgentId: parent.agentId,
    parentAccountId: parent.accountId,
    childAgentId: agentId,
    canChildRunUnderAccount: canRunUnderAccount(getAdapter(agentId)),
    requestedLabel: request.account,
    localLoginLabels: config.agentLocalAccountLabels ?? {},
  });
}

function chosenOverridesOf(chosenByHome: ChosenByHome | null) {
  if (chosenByHome === null) return undefined;
  return { gitWorkspace: chosenByHome.gitWorkspace, spawnEnv: chosenByHome.spawnEnv, onDispose: chosenByHome.onDispose };
}

function spawnRequestRefusal(chosenByHome: ChosenByHome | null, request: AgentSpawnRequest): SpawnOutcome | null {
  if (chosenByHome === null && request.egress !== undefined) return { ok: false, status: 400, error: 'egress applies only when spawning on a linked machine' };
  if (request.agent && !isKnownAgentId(request.agent)) return { ok: false, status: 400, error: `unknown agent ${request.agent}` };
  return null;
}

const PARENT_ENDED_MESSAGE = 'this session ended before its child could start, so nothing was spawned';

const BYTES_PER_MEGABYTE = 1024 * 1024;

const SPAWN_START_WAIT_LIMIT_MS = 30_000;

type SpawnOutcome =
  | { ok: true; sessionId: string; name: string; unpushedNote?: string }
  | { ok: false; status: number; error: string };

function spawnAgentSetup(agentId: string, request: AgentSpawnRequest): AgentSetup | undefined {
  const selection = choiceSelection(agentId, { model: request.model, effort: request.effort });
  return selection ? { ...selection, instructions: '' } : undefined;
}

function chromeRefusal(agentId: string, accountFolder: string | null): string | null {
  const adapter = getAdapter(agentId);
  if (!adapter?.browserExtension || !adapter.accountHomeProfile) return `${adapter?.label ?? agentId} has no browser extension flag, so chrome needs claude-code`;
  const { setupDoneKey, setupHint } = adapter.browserExtension;
  const isSetupDone = readGlobalSettingAtLaunch(adapter.accountHomeProfile, setupDoneKey, { env: process.env, accountFolder }) === true;
  return isSetupDone ? null : setupHint;
}

function unrecordableSpawn(saveProblem: string): SpawnOutcome {
  return { ok: false, status: 503, error: `nothing was spawned, because a restart now would lose track of it: ${saveProblem}` };
}

function namesTakenUnder({ channelsByChildId, listAllSessions }: Pick<AgentApiRuntime, 'channelsByChildId' | 'listAllSessions'>, parentId: string): string[] {
  const ownChildNames = [...channelsByChildId.values()].filter((channel) => channel.parentId === parentId).map(({ childName }) => childName);
  return [...listAllSessions().map(({ configuredName }) => configuredName), ...ownChildNames];
}

function watchParentEnding(parent: ChildParent) {
  let hasExited = false;
  const noteEnded = () => { hasExited = true; };
  parent.on('exit', noteEnded);
  parent.on('teardown', noteEnded);
  return {
    hasEnded: () => hasExited || parent._destroyed || RESTARTABLE_STATES.includes(parent.state),
    stop: () => { parent.off('exit', noteEnded); parent.off('teardown', noteEnded); },
  };
}

interface StartChildDeps {
  parent: ChildParent;
  id: string;
  name: string;
  startDeadlineMs: number;
  attachment: ReturnType<AttachmentFor>;
  runtime: AgentApiRuntime;
  abandonChild: (reason: string, outcome?: SpawnOutcome) => SpawnOutcome;
  abandonOutwaitedChild: () => Promise<SpawnOutcome>;
}

async function startAttachedChild({ parent, id, name, startDeadlineMs, attachment, runtime, abandonChild, abandonOutwaitedChild }: StartChildDeps): Promise<SpawnOutcome> {
  const { broadcastControl, childRecord, spawnGate, readBudgetHoldReason } = runtime;
  parent.beginAgentSpawn();
  const parentWatch = watchParentEnding(parent);
  let budgetRefusal: SpawnOutcome | null = null;
  try {
    const spawned = attachment.open();
    const announce = () => broadcastControl({ type: 'session-added', ...projectSessionCard(spawned) });
    const beforeStart = async () => {
      const holdReason = await readBudgetHoldReason();
      if (holdReason === null) return true;
      budgetRefusal = { ok: false, status: 429, error: `no new sessions: ${holdReason}` };
      return false;
    };
    const startAttempt = checkOutThenStart({ child: spawned, spawnGate, startDeadlineMs, announce, isParentAlive: () => !parentWatch.hasEnded(), beforeStart });
    attachment.trackStart(startAttempt);
    const startOutcome = await startAttempt;
    if (parentWatch.hasEnded()) return abandonChild('the parent ended while the child waited to start', { ok: false, status: 409, error: PARENT_ENDED_MESSAGE });
    if (budgetRefusal !== null) return abandonChild('a budget hold engaged while the child waited to start', budgetRefusal);
    if (startOutcome === 'outwaited') return await abandonOutwaitedChild();
    if (!spawned.hasLivePty) return abandonChild(...describeStoppedStart(spawned));
    attachment.noteStarted();
    const saveProblem = await childRecord.saveProblemOf(id);
    return saveProblem === null ? { ok: true, sessionId: id, name } : abandonChild(`the child cannot be saved: ${saveProblem}`, unrecordableSpawn(saveProblem));
  } catch (error) {
    if (parentWatch.hasEnded()) return abandonChild('the parent ended while the child waited to start', { ok: false, status: 409, error: PARENT_ENDED_MESSAGE });
    if (isQueueAdmissionTimeout(error)) return await abandonOutwaitedChild();
    return abandonChild(`spawn failed: ${errorMessage(error)}`);
  } finally {
    parentWatch.stop();
    parent.finishAgentSpawn();
  }
}

function createAgentSpawner(runtime: AgentApiRuntime, attachmentFor: AttachmentFor) {
  const { config, listAllSessions, memoryAdmission, readBudgetHoldReason, logger } = runtime;

  async function describeMemoryShortfall(): Promise<string | null> {
    const shortfall = await memoryAdmission?.describeShortfallNow('session') ?? null;
    if (shortfall === null) return null;
    const toMegabytes = (bytes: number) => Math.round(bytes / BYTES_PER_MEGABYTE);
    const heldDetails = [
      ...(shortfall.heldBytes > 0 ? [`${toMegabytes(shortfall.heldBytes)} MB held for recent starts`] : []),
      ...(shortfall.waitingStartCount > 0 ? [`${shortfall.waitingStartCount} ${shortfall.waitingStartCount === 1 ? 'start' : 'starts'} already waiting for memory`] : []),
    ];
    const heldClause = heldDetails.length > 0 ? ` (${heldDetails.join(', ')})` : '';
    return `memory is low: ${toMegabytes(shortfall.headroomBytes)} MB free${heldClause}, and a new session needs ${toMegabytes(shortfall.reserveBytes)} MB. Try again once other work finishes`;
  }

  async function refuseByBudget(parent: ChildParent): Promise<SpawnOutcome | null> {
    const holdReason = await readBudgetHoldReason();
    if (holdReason !== null) return { ok: false, status: 429, error: `no new sessions: ${holdReason}` };
    const allowance = decideSpawnAllowance(parent.agentSpawnBudget());
    if (allowance.ok) return null;
    return { ok: false, status: allowance.status, error: allowance.reason };
  }

  async function spawn(parent: ChildParent, request: AgentSpawnRequest, startDeadlineMs = clock.nowMs() + SPAWN_START_WAIT_LIMIT_MS, chosenByHome: ChosenByHome | null = null): Promise<SpawnOutcome> {
    const budgetRefusal = await refuseByBudget(parent);
    if (budgetRefusal) return budgetRefusal;
    const requestRefusal = spawnRequestRefusal(chosenByHome, request); if (requestRefusal) return requestRefusal;
    const agentId = request.agent || parent.agentId;
    const childAccount = resolveChildAccountForSpawn(config, parent, agentId, request, chosenByHome);
    if ('refusal' in childAccount) return { ok: false, status: 400, error: childAccount.refusal };
    const accountFolder = config.agentAccounts?.find((account) => account.id === childAccount.accountId)?.folder ?? null;
    const chromeSetupRefusal = request.chrome ? chromeRefusal(agentId, accountFolder) : null;
    if (chromeSetupRefusal !== null) return { ok: false, status: 400, error: chromeSetupRefusal };
    const resumeRefusal = request.resume ? conversationResumeRefusal(agentId, request.resume, [parent.path], listAllSessions()) : null;
    if (resumeRefusal !== null) return { ok: false, status: 400, error: resumeRefusal };
    if (parent._destroyed || RESTARTABLE_STATES.includes(parent.state)) return { ok: false, status: 409, error: PARENT_ENDED_MESSAGE };
    const takenConversationRefusal = request.resume ? conversationHolderRefusal(request.resume, listAllSessions()) : null;
    if (takenConversationRefusal !== null) return { ok: false, status: 400, error: takenConversationRefusal };
    const budget = parent.agentSpawnBudget();

    const name = chosenByHome?.name ?? deriveChildSessionName({ requestedName: request.name, brief: request.prompt, parentName: isHomeParent(parent) ? parent.name : parent.configuredName }, namesTakenUnder(runtime, parent.id));
    const id = chosenByHome?.id ?? `${AGENT_LANE_TAG}-${crypto.randomUUID()}`;
    const project: ProjectEntry = {
      id,
      name,
      path: parent.path,
      dangerouslySkipPermissions: parent.dangerouslySkipPermissions,
      saneYolo: parent.saneYolo,
      agentSetup: spawnAgentSetup(agentId, request),
      ...(childAccount.accountId ? { accountId: childAccount.accountId } : {}),
      ...(request.resume ? { resumeSessionId: request.resume } : {}),
      ...(chosenByHome?.integrationBranch ? { baseBranch: chosenByHome.integrationBranch } : {}),
    };

    const attachment = attachmentFor(parent, {
      project, agentId, agentDepth: budget.depth + 1, brief: request.prompt, doneMeans: request.done ?? [], outputContract: resolvedOutputContractOf(request, chosenByHome), usesBrowserExtension: request.chrome === true, ...(chosenByHome?.isHomeEgress === true ? { isHomeEgress: true } : {}),
    }, null, chosenOverridesOf(chosenByHome));
    const abandonChild = (reason: string, outcome: SpawnOutcome = { ok: false, status: 500, error: SPAWN_FAILED_MESSAGE }): SpawnOutcome => {
      logger.warn(`[${AGENT_LANE_TAG} ${name}] ${reason}`);
      attachment.abandon();
      return outcome;
    };
    const abandonOutwaitedChild = async (): Promise<SpawnOutcome> => {
      const roomShortfall = await describeMemoryShortfall() ?? 'other sessions are still starting. Try again once they have';
      return abandonChild(`the child waited ${SPAWN_START_WAIT_LIMIT_MS / 1000} s to start`, { ok: false, status: 503, error: `the new session could not start within ${SPAWN_START_WAIT_LIMIT_MS / 1000} s: ${roomShortfall}` });
    };

    return startAttachedChild({ parent, id, name, startDeadlineMs, attachment, runtime, abandonChild, abandonOutwaitedChild });
  }

  return { spawn, refuseByBudget };
}

type AgentSpawner = ReturnType<typeof createAgentSpawner>;

export { createAgentSpawner, namesTakenUnder, SPAWN_START_WAIT_LIMIT_MS, unrecordableSpawn };
export type { AgentSpawner, SpawnOutcome };
