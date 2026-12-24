import crypto from 'node:crypto';
import { canRunUnderAccount, getAdapter, isKnownAgentId } from '../../session/adapters/index.ts';
import { readGlobalSettingAtLaunch } from '../../session/agent-home.ts';
import { resolveSpawnedSessionAccount } from '../../session/core/agent-account-core.ts';
import { projectSessionCard } from '../../session/core/snapshot-projection.ts';
import type { Session } from '../../session/sessions.ts';
import type { AgentSpawnRequest } from '../../shared/contracts/session.ts';
import type { AgentSetup } from '../../shared/contracts/agent-models.ts';
import { choiceSelection } from '../../shared/agent-models-core.ts';
import type { ProjectEntry } from '../config-store.ts';
import { decideSpawnAllowance, deriveChildSessionName } from '../core/agent-api-core.ts';
import type { ChildWorktree } from '../core/agent-api-core.ts';
import { registerEphemeralSession } from '../lanes/ephemeral-session.ts';
import { RESTARTABLE_STATES } from '../../shared/states.ts';
import { conversationHolderRefusal, conversationResumeRefusal } from '../session/conversation-resume.ts';
import { errorMessage } from '../../shared/text.ts';
import { isQueueAdmissionTimeout } from '../spawn-gate.ts';
import { clock } from '../../shared/clock.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { isHomeParent } from './home-parent.ts';
import type { ChildParent } from './home-parent.ts';

const SPAWN_FAILED_MESSAGE = 'could not spawn the session';

interface ChosenByHome {
  id: string;
  name: string;
  integrationBranch: string | null;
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

function createAgentSpawner(runtime: AgentApiRuntime, channels: ChildChannels) {
  const { config, agentSessions, listAllSessions, makeSession, wireSessionEvents, closeSessionDataClients, broadcastControl, spawnGate, recordLane, memoryAdmission, readBudgetHoldReason, logger } = runtime;
  const { noteEndCause, forgetLink, openChildChannel, settleChildWorktree } = channels;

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

  async function describeMemoryShortfallWhileParentLives(parent: ChildParent): Promise<{ hasParentEnded: boolean; memoryShortfall: string | null }> {
    let hasParentEnded = parent._destroyed;
    const noteParentEnded = () => { hasParentEnded = true; };
    parent.on('exit', noteParentEnded);
    parent.on('teardown', noteParentEnded);
    try {
      const memoryShortfall = await describeMemoryShortfall();
      return { hasParentEnded: hasParentEnded || parent._destroyed, memoryShortfall };
    } finally {
      parent.off('exit', noteParentEnded);
      parent.off('teardown', noteParentEnded);
    }
  }

  async function spawn(parent: ChildParent, request: AgentSpawnRequest, startDeadlineMs = clock.nowMs() + SPAWN_START_WAIT_LIMIT_MS, chosenByHome: ChosenByHome | null = null): Promise<SpawnOutcome> {
    const budgetRefusal = await refuseByBudget(parent);
    if (budgetRefusal) return budgetRefusal;
    if (request.agent && !isKnownAgentId(request.agent)) {
      return { ok: false, status: 400, error: `unknown agent ${request.agent}` };
    }
    const agentId = request.agent || parent.agentId;
    const childAccount = resolveSpawnedSessionAccount({
      accounts: config.agentAccounts ?? [],
      defaults: config.agentAccountDefaults ?? {},
      parentAgentId: parent.agentId,
      parentAccountId: parent.accountId,
      childAgentId: agentId,
      canChildRunUnderAccount: canRunUnderAccount(getAdapter(agentId)),
      requestedLabel: request.account,
      localLoginLabels: config.agentLocalAccountLabels ?? {},
    });
    if ('refusal' in childAccount) return { ok: false, status: 400, error: childAccount.refusal };
    const accountFolder = config.agentAccounts?.find((account) => account.id === childAccount.accountId)?.folder ?? null;
    const chromeSetupRefusal = request.chrome ? chromeRefusal(agentId, accountFolder) : null;
    if (chromeSetupRefusal !== null) return { ok: false, status: 400, error: chromeSetupRefusal };
    const resumeRefusal = request.resume ? conversationResumeRefusal(agentId, request.resume, [parent.path], listAllSessions()) : null;
    if (resumeRefusal !== null) return { ok: false, status: 400, error: resumeRefusal };
    const { hasParentEnded, memoryShortfall } = await describeMemoryShortfallWhileParentLives(parent);
    if (hasParentEnded) return { ok: false, status: 409, error: PARENT_ENDED_MESSAGE };
    if (memoryShortfall) return { ok: false, status: 503, error: memoryShortfall };
    const budgetRefusalAfterMemoryRead = await refuseByBudget(parent);
    if (budgetRefusalAfterMemoryRead) return budgetRefusalAfterMemoryRead;
    if (parent._destroyed || RESTARTABLE_STATES.includes(parent.state)) return { ok: false, status: 409, error: PARENT_ENDED_MESSAGE };
    const takenConversationRefusal = request.resume ? conversationHolderRefusal(request.resume, listAllSessions()) : null;
    if (takenConversationRefusal !== null) return { ok: false, status: 400, error: takenConversationRefusal };
    const budget = parent.agentSpawnBudget();

    const existingNames = listAllSessions().map((session) => session.name);
    const name = chosenByHome?.name ?? deriveChildSessionName({ requestedName: request.name, brief: request.prompt, parentName: parent.name }, existingNames);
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

    let child: Session | null = null;
    let worktreeAtStart: ChildWorktree | null = null;
    let startAttempt: Promise<unknown> = Promise.resolve();
    let released = false;
    let detachFromParent = () => {};
    const releaseChildSlot = () => {
      if (released) return;
      released = true;
      detachFromParent();
      parent.noteAgentChildExit();
      broadcastControl({ type: 'session-removed', id, session: name });
      if (!child) return;
      void settleChildWorktree(parent, child, name, startAttempt, worktreeAtStart).then(() => {
        if (isHomeParent(parent)) parent.onChildSettled();
      });
    };
    const abandonChild = (reason: string, outcome: SpawnOutcome = { ok: false, status: 500, error: SPAWN_FAILED_MESSAGE }): SpawnOutcome => {
      logger.warn(`[${AGENT_LANE_TAG} ${name}] ${reason}`);
      child?.destroy();
      releaseChildSlot();
      forgetLink(id);
      return outcome;
    };
    const abandonOutwaitedChild = async (): Promise<SpawnOutcome> => {
      const roomShortfall = await describeMemoryShortfall() ?? 'other sessions are still starting. Try again once they have';
      return abandonChild(`the child waited ${SPAWN_START_WAIT_LIMIT_MS / 1000} s to start`, { ok: false, status: 503, error: `the new session could not start within ${SPAWN_START_WAIT_LIMIT_MS / 1000} s: ${roomShortfall}` });
    };

    parent.beginAgentSpawn();
    try {
      const spawned = makeSession(project, config, {
        agent: agentId,
        agentDepth: budget.depth + 1,
        parent: { sessionId: parent.id, box: null },
        holdsQuestionsForParent: true,
        ephemeral: true,
        initialPrompt: request.prompt,
        doneMeans: request.done ?? [],
        ...(request.chrome ? { extraClaudeArgs: [...(getAdapter(agentId)?.browserExtension?.launchArgs ?? [])] } : {}),
      });
      child = spawned;
      detachFromParent = openChildChannel(parent, spawned, name, { hasRequestedDone: (request.done?.length ?? 0) > 0 });
      wireSessionEvents(spawned);
      registerEphemeralSession({
        map: agentSessions, id, sess: spawned, closeSessionDataClients, logPrefix: AGENT_LANE_TAG, name, recordLane,
      });
      spawned.on('exit', () => { if (!released) noteEndCause(id, 'exited', worktreeAtStart !== null); });
      spawned.on('teardown', () => { if (!released) noteEndCause(id, 'operator', worktreeAtStart !== null); });
      spawned.on('exit', releaseChildSlot);
      spawned.on('teardown', releaseChildSlot);
      const isStartStillWanted = () => !spawned._destroyed && clock.nowMs() < startDeadlineMs;
      const gatedStart = spawnGate.run(async () => {
        if (!isStartStillWanted()) return spawned._destroyed ? 'gone' : 'outwaited';
        broadcastControl({
          type: 'session-added',
          ...projectSessionCard(spawned, { id, name }),
        });
        await spawned.start();
        return 'started';
      }, { claimant: spawned, isStillWanted: isStartStillWanted, admissionTimeoutMs: Math.max(0, startDeadlineMs - clock.nowMs()) });
      startAttempt = gatedStart;
      if (await gatedStart === 'outwaited') return await abandonOutwaitedChild();
      if (!spawned.hasLivePty) return abandonChild('the child never reached a live terminal');
      worktreeAtStart = spawned.getWorktreeCarry();
      return { ok: true, sessionId: id, name };
    } catch (error) {
      if (isQueueAdmissionTimeout(error)) return await abandonOutwaitedChild();
      return abandonChild(`spawn failed: ${errorMessage(error)}`);
    } finally {
      parent.finishAgentSpawn();
    }
  }


  return { spawn, refuseByBudget };
}

type AgentSpawner = ReturnType<typeof createAgentSpawner>;

export { createAgentSpawner, SPAWN_START_WAIT_LIMIT_MS };
export type { AgentSpawner, SpawnOutcome };
