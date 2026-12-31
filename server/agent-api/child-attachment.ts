import { getAdapter } from '../../session/adapters/index.ts';
import { resumePromptFor } from '../../session/core/auto-resume.ts';
import type { Session } from '../../session/sessions.ts';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import type { StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';
import type { ChildEndCause } from '../core/agent-api-core.ts';
import { formatOutputContractBrief } from '../core/output-contract-core.ts';
import { registerEphemeralSession } from '../lanes/ephemeral-session.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { isHomeParent } from './home-parent.ts';
import type { ChildParent } from './home-parent.ts';
import type { SpawnedChildFacts } from './spawned-child-record.ts';

const INTERRUPTED_BRIEF_LINE = 'Glimmervoid restarted before this conversation was saved, so you start again from your brief. Part of the work may already be done: check the current state, such as files and git status, before repeating it.';
const FINISHED_BRIEF_LINE = 'Glimmervoid restarted and this conversation is gone, so all you have is your brief. You had already finished a turn on it: do not repeat that work. Check what is done, such as files and git status, then stop and wait for the next message.';

const LAUNCHING_STATES: ReadonlySet<SessionState> = new Set([STATES.INITIALIZING, STATES.STARTING]);
const EXITED_STATES: ReadonlySet<SessionState> = new Set([STATES.DONE, STATES.FAILED]);
const STOPPED_STATES: ReadonlySet<SessionState> = new Set([STATES.DORMANT, ...EXITED_STATES]);

interface ChildAttachment {
  open: () => Session;
  trackStart: (startAttempt: Promise<unknown>) => void;
  noteStarted: () => void;
  finishEnding: (cause: ChildEndCause) => void;
  abandon: () => void;
}

function isUnfinished({ project }: StoredSpawnedChild): boolean {
  return project.wasWorking !== false;
}

function openingPromptOf({ brief }: SpawnedChildFacts, stored: StoredSpawnedChild | null): string {
  if (stored === null) return brief;
  return `${isUnfinished(stored) ? INTERRUPTED_BRIEF_LINE : FINISHED_BRIEF_LINE}\n\n${brief}`;
}

function promptSuffixOf({ outputContract }: SpawnedChildFacts): string | null {
  return outputContract === undefined ? null : formatOutputContractBrief(outputContract.schema);
}

interface ChildAttachmentOverrides {
  gitWorkspace?: GitWorkspace;
  spawnEnv?: Record<string, string | undefined>;
  onDispose?: () => void;
}

function optionalSessionOverrides(overrides: ChildAttachmentOverrides | undefined): { gitWorkspace?: GitWorkspace; spawnEnv?: Record<string, string | undefined> } {
  if (overrides === undefined) return {};
  return {
    ...(overrides.gitWorkspace === undefined ? {} : { gitWorkspace: overrides.gitWorkspace }),
    ...(overrides.spawnEnv === undefined ? {} : { spawnEnv: overrides.spawnEnv }),
  };
}

function describeFailedReturn(childName: string, failureReason: string | null): string {
  const reason = failureReason === null ? '' : `: ${failureReason}`;
  return `${childName} did not start again after Glimmervoid restarted${reason}. Its conversation and its work are kept, so the operator can start it from its card; you can also close it and spawn a replacement`;
}

function createChildAttacher(runtime: AgentApiRuntime, channels: ChildChannels) {
  const { config, agentSessions, makeSession, wireSessionEvents, closeSessionDataClients, broadcastControl, recordLane, childRecord, endCauseByChildId } = runtime;
  const { noteEndCause, forgetLink, openChildChannel, settleChildWorktree, tellParent } = channels;

  return function attachmentFor(parent: ChildParent, facts: SpawnedChildFacts, stored: StoredSpawnedChild | null = null, overrides?: ChildAttachmentOverrides): ChildAttachment {
    const { project: { id, name }, agentId, agentDepth, doneMeans, usesBrowserExtension } = facts;
    let child: Session | null = null;
    let hadWorktree = stored?.hadWorktree ?? false;
    let startAttempt: Promise<unknown> = Promise.resolve();
    let isReleased = false;
    let isExitFinal = stored === null;
    let detachFromParent = () => {};

    async function settleChild(endedChild: Session): Promise<void> {
      await settleChildWorktree(parent, endedChild, name, startAttempt, hadWorktree);
      if (isHomeParent(parent)) parent.onChildSettled();
    }

    function release(): void {
      if (isReleased) return;
      isReleased = true;
      detachFromParent(); overrides?.onDispose?.();
      parent.noteAgentChildExit();
      broadcastControl({ type: 'session-removed', id, session: name });
      if (child) childRecord.trackEnding(id, endCauseByChildId.get(id) ?? 'operator', settleChild(child));
    }

    function endWith(cause: ChildEndCause): void {
      if (!isReleased) noteEndCause(id, cause, hadWorktree);
      release();
    }

    function keepUntilItReturns(session: Session): void {
      const resumePrompt = resumePromptFor(facts.project);
      session.holdResumePromptForNextStart(resumePrompt);
      session.on('state-change', ({ to, event }: { to: SessionState; event: string }) => {
        if (isExitFinal || LAUNCHING_STATES.has(to)) return;
        if (event === 'user_kill' || !STOPPED_STATES.has(to)) {
          isExitFinal = true;
          return;
        }
        session.holdResumePromptForNextStart(resumePrompt);
        tellParent(id, describeFailedReturn(name, session.failureReason));
      });
    }

    function open(): Session {
      childRecord.open(facts, parent);
      const session = makeSession(facts.project, config, {
        agent: agentId,
        agentDepth,
        parent: { sessionId: parent.id, box: null },
        holdsQuestionsForParent: true,
        ephemeral: true,
        initialPrompt: openingPromptOf(facts, stored),
        doneMeans, promptSuffix: promptSuffixOf(facts), ...optionalSessionOverrides(overrides),
        ...(usesBrowserExtension ? { extraClaudeArgs: [...(getAdapter(agentId)?.browserExtension?.launchArgs ?? [])] } : {}),
      });
      child = session;
      detachFromParent = openChildChannel(parent, session, name, {
        hasRequestedDone: doneMeans.length > 0,
        ...(stored ? { reportPhase: stored.reportPhase, mailboxes: { toParent: stored.toParent, toChild: stored.toChild } } : {}),
      });
      wireSessionEvents(session);
      registerEphemeralSession({
        map: agentSessions, id, sess: session, closeSessionDataClients, logPrefix: AGENT_LANE_TAG, name, recordLane, staysAfter: (stop) => stop === 'server-stop' || !isExitFinal,
      });
      if (stored) keepUntilItReturns(session);
      session.on('state-change', ({ to }: { to: SessionState }) => { if (isExitFinal && EXITED_STATES.has(to)) childRecord.noteEnding(id, { cause: 'exited', isSettled: false }); });
      session.on('exit', () => { if (isExitFinal) endWith('exited'); });
      session.on('teardown', ({ cause }: { cause: SessionEndCause }) => { if (cause === 'server_stopped') { overrides?.onDispose?.(); return; } endWith('operator'); });
      return session;
    }

    return {
      open,
      finishEnding: (cause) => {
        endWith(cause);
        child?.destroy();
      },
      trackStart: (attempt) => { startAttempt = attempt; },
      noteStarted: () => {
        hadWorktree ||= Boolean(child?.getWorktreeCarry());
        childRecord.noteStarted(id, hadWorktree);
      },
      abandon: () => {
        child?.destroy();
        release();
        forgetLink(id);
      },
    };
  };
}

type AttachmentFor = ReturnType<typeof createChildAttacher>;

export { createChildAttacher, isUnfinished };
export type { AttachmentFor };
