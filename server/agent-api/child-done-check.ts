import type { Session } from '../../session/sessions.ts';
import type { ChildStopReason } from '../../shared/contracts/session.ts';
import type { VerificationRun } from '../../shared/contracts/verification.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { errorMessage } from '../../shared/text.ts';
import type { ChildEndCause, ChildWorktree } from '../core/agent-api-core.ts';
import { buildChildEndEntry, classifyChildStateStop, evaluateChildDoneStatus, shouldPostStopNote } from '../core/child-channel-core.ts';
import type { ChannelEntry, ChildDoneStatus, ChildStopClassification } from '../core/child-channel-core.ts';
import { isAtUsageLimit } from './account-limits.ts';
import type { AgentApiRuntime, ChannelLink } from './agent-api-context.ts';

const endedRunByLink = new WeakMap<ChannelLink, VerificationRun | null>();

function evaluateLinkDoneStatus(
  link: ChannelLink | undefined,
  verification: AgentApiRuntime['verification'],
  isSandboxConfigOn: boolean,
  hadWorktree = false,
  latestRunOverride?: VerificationRun | null,
): ChildDoneStatus {
  if (link === undefined) return { status: 'none' };
  const latestRun = latestRunOverride !== undefined ? latestRunOverride : (verification?.latestRun(link.child.id) ?? null);
  return evaluateChildDoneStatus({
    hasRequestedDone: link.hasRequestedDone,
    agentDoneLines: link.child.agentDoneLines,
    hasOwnWorktree: hadWorktree || link.child.hasOwnWorktree || link.worktreeOwnership === 'own',
    hasVerification: verification !== null && !isSandboxConfigOn && !verification.isSessionSandboxOn(),
    latestRun,
    staleRun: link.staleDoneRun,
    currentWorktreeSig: link.child.worktreeSignature(),
  });
}

function snapshotLinkEndedRun(link: ChannelLink, verification: AgentApiRuntime['verification'], isSandboxConfigOn: boolean, hadWorktree = false): void {
  if (link.child.hasOwnWorktree) link.worktreeOwnership = 'own';
  if (!endedRunByLink.has(link)) endedRunByLink.set(link, verification?.latestRun(link.child.id) ?? null);
  link.endedDoneStatus ??= evaluateLinkDoneStatus(link, verification, isSandboxConfigOn, hadWorktree);
}

function clearLinkEndedRun(link: ChannelLink): void {
  endedRunByLink.delete(link);
}

function resolveLinkStateStop(
  link: ChannelLink,
  from: SessionState,
  to: SessionState,
  event: string | undefined,
  endCause: ChildEndCause | null,
  verification: AgentApiRuntime['verification'],
  isSandboxConfigOn: boolean,
): ChildStopClassification | null {
  if (link.child.hasOwnWorktree) link.worktreeOwnership = 'own';
  if (to === STATES.DONE || to === STATES.FAILED) {
    snapshotLinkEndedRun(link, verification, isSandboxConfigOn);
    return null;
  }
  if ((to === STATES.WAITING && link.child._conversationApproval?.kind === 'question') || !shouldPostStopNote(from, to, event)) return null;
  const doneStatus = link.endedDoneStatus ?? evaluateLinkDoneStatus(link, verification, isSandboxConfigOn);
  return classifyChildStateStop({ state: to, reportPhase: link.reportPhase, doneStatus, endCause });
}

function recheckTurnEndDoneStatus(
  link: ChannelLink,
  to: SessionState,
  runtime: AgentApiRuntime,
  endCause: ChildEndCause | null,
  onStale: (classification: ChildStopClassification) => void,
): void {
  if ((to !== STATES.IDLE && to !== STATES.COMPLETE) || link.child.worktreeDir === null || link.child.agentDoneLines.length === 0) return;
  const isSandboxOn = runtime.config.sessionSandbox === true;
  if (runtime.verification === null || isSandboxOn || runtime.verification.isSessionSandboxOn()) return;
  const latestRun = runtime.verification.latestRun(link.child.id);
  if (latestRun === null) return;
  link.child.worktreeLifecycle.computeGateTree().then((tree) => {
    if (tree === null) return;
    const doneStatus = evaluateLinkDoneStatus(link, runtime.verification, isSandboxOn, false, latestRun);
    if (doneStatus.status !== 'unmet') return;
    const classification = classifyChildStateStop({ state: to, reportPhase: link.reportPhase, doneStatus, endCause });
    if (classification.stopReason !== undefined) onStale(classification);
  }).catch((error: unknown) => {
    runtime.logger.warn(`[child-channels] turn-end freshness check failed for ${link.child.id}: ${errorMessage(error)}`);
  });
}

async function resolveExitDoneStatus(
  child: Session,
  link: ChannelLink | undefined,
  worktree: ChildWorktree | null,
  hadWorktreeAtStart: boolean,
  runtime: AgentApiRuntime,
): Promise<ChildDoneStatus> {
  const isSandboxOn = runtime.config.sessionSandbox === true;
  if (worktree !== null) await child.worktreeLifecycle.computeGateTree();
  const savedRun = link ? (runtime.verification?.latestRun(child.id) ?? endedRunByLink.get(link) ?? null) : null;
  if (worktree !== null && link !== undefined) return evaluateLinkDoneStatus(link, runtime.verification, isSandboxOn, true, savedRun);
  return link?.endedDoneStatus ?? evaluateLinkDoneStatus(link, runtime.verification, isSandboxOn, hadWorktreeAtStart, savedRun);
}

function buildLinkEndEntry({
  child, childName, cause, link, doneStatus, worktree, hadWorktreeAtStart, isWorktreeKept, runtime, at,
}: {
  child: Session;
  childName: string;
  cause: ChildEndCause;
  link: ChannelLink | undefined;
  doneStatus: ChildDoneStatus;
  worktree: ChildWorktree | null;
  hadWorktreeAtStart: boolean;
  isWorktreeKept: boolean;
  runtime: AgentApiRuntime;
  at: number;
}): ChannelEntry {
  const lastMessage = link?.lastChildMessage ?? null;
  if (link) link.lastChildMessage = null;
  return buildChildEndEntry({
    childName,
    cause,
    childState: child.state,
    reportPhase: link?.reportPhase ?? 'open',
    doneStatus,
    worktree,
    hadWorktreeAtStart,
    isWorktreeKept,
    isAtUsageLimit: isAtUsageLimit(child, child.state, runtime),
    lastMessage,
    at,
  });
}

function glimmervoidNoteEntry(text: string, at: number, wakes: boolean, stopReason?: ChildStopReason): ChannelEntry {
  return { author: 'glimmervoid', text, at, wakes, ...(stopReason === undefined ? {} : { stopReason }) };
}

export { buildLinkEndEntry, clearLinkEndedRun, evaluateLinkDoneStatus, glimmervoidNoteEntry, recheckTurnEndDoneStatus, resolveExitDoneStatus, resolveLinkStateStop, snapshotLinkEndedRun };
