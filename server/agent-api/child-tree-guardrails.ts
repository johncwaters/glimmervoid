import type { SessionState } from '../../shared/states.ts';
import type { AgentDoneLine } from '../../shared/contracts/session.ts';
import type { VerificationRun } from '../../shared/contracts/verification.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { hasWakingUnread } from '../core/mailbox-core.ts';
import { checkAgentSendLimit, evaluateIdleTreeDeadlock } from '../core/child-tree-guardrails-core.ts';
import type { IdleTreeChildSummary, AgentSendRecord } from '../core/child-tree-guardrails-core.ts';
import type { AgentApiRuntime, ChannelLink } from './agent-api-context.ts';
import { evaluateLinkDoneStatus } from './child-done-check.ts';
import type { ChildParent } from './home-parent.ts';

interface GuardrailSession {
  id: string;
  name: string;
  state: SessionState;
  _destroyed: boolean;
  hasOwnWorktree: boolean;
  agentDoneLines: readonly AgentDoneLine[];
  worktreeSignature(): string | null;
}

interface GuardrailLink {
  parent: ChildParent | GuardrailSession;
  child: GuardrailSession;
  hasRequestedDone: boolean;
  worktreeOwnership: 'own' | 'shared' | 'none';
  staleDoneRun: VerificationRun | null;
}

interface GuardrailVerification {
  latestRun(sessionId: string): VerificationRun | null;
  isSessionSandboxOn(): boolean;
}

interface GuardrailDeps {
  linksByChildId: ReadonlyMap<string, GuardrailLink>;
  placedLinksByChildId?: ReadonlyMap<string, unknown>;
  channelsByChildId: ReadonlyMap<string, AgentChannel>;
  verification: GuardrailVerification | null;
  isSandboxConfigOn: boolean;
  isAsleepUntilWake: (childId: string) => boolean;
  now: () => number;
  postRecoveryNote: (childId: string, text: string) => void;
}

type AgentSendGuardOutcome =
  | { ok: true; refund: () => void }
  | { ok: false; reason: string };

function isUnfinishedDone(link: GuardrailLink, verification: GuardrailVerification | null, isSandboxConfigOn: boolean): boolean {
  const doneStatus = evaluateLinkDoneStatus(
    link as ChannelLink,
    verification as AgentApiRuntime['verification'],
    isSandboxConfigOn,
  );
  return doneStatus.status === 'unmet';
}

function collectTreeState(
  childIds: ReadonlySet<string>,
  deps: Pick<GuardrailDeps, 'linksByChildId' | 'placedLinksByChildId' | 'channelsByChildId' | 'verification' | 'isSandboxConfigOn' | 'isAsleepUntilWake'>,
): { children: IdleTreeChildSummary[]; parentHasWakingUnread: boolean; firstChildId: string | null; hasPlacedChild: boolean } {
  const children: IdleTreeChildSummary[] = [];
  let parentHasWakingUnread = false;
  let firstChildId: string | null = null;
  let hasPlacedChild = false;
  for (const childId of childIds) {
    const channel = deps.channelsByChildId.get(childId);
    if (channel && hasWakingUnread(channel.toParent)) parentHasWakingUnread = true;
    if (deps.placedLinksByChildId?.has(childId)) {
      hasPlacedChild = true;
      continue;
    }
    const link = deps.linksByChildId.get(childId);
    if (!link || !channel || link.child._destroyed) continue;
    firstChildId ??= childId;
    children.push({
      childId,
      childName: channel.childName,
      state: link.child.state,
      hasUnfinishedDone: isUnfinishedDone(link, deps.verification, deps.isSandboxConfigOn),
      isAsleepUntilWake: deps.isAsleepUntilWake(childId),
    });
  }
  return { children, parentHasWakingUnread, firstChildId, hasPlacedChild };
}

export function createChildTreeGuardrails(deps: GuardrailDeps) {
  const sendHistoryBySender = new WeakMap<object, AgentSendRecord[]>();
  const lastRecoveryAtByParent = new WeakMap<object, number>();
  const childIdsByParentId = new Map<string, Set<string>>();

  function trackChild(parentId: string, childId: string): void {
    const existing = childIdsByParentId.get(parentId) ?? new Set<string>();
    existing.add(childId);
    childIdsByParentId.set(parentId, existing);
  }

  function untrackChild(parentId: string, childId: string): void {
    const existing = childIdsByParentId.get(parentId);
    if (!existing) return;
    existing.delete(childId);
    if (existing.size === 0) childIdsByParentId.delete(parentId);
  }

  function checkAgentSend(sender: object, targetId: string, text: string): AgentSendGuardOutcome {
    const history = sendHistoryBySender.get(sender) ?? [];
    const checked = checkAgentSendLimit(history, targetId, text, deps.now());
    if (!checked.ok) return checked;
    sendHistoryBySender.set(sender, [...checked.recent, checked.record]);
    return { ok: true, refund: () => { sendHistoryBySender.set(sender, (sendHistoryBySender.get(sender) ?? []).filter((record) => record !== checked.record)); } };
  }

  function checkParentTree(parent: ChildParent | GuardrailSession): void {
    if ('isOnAnotherMachine' in parent && parent.isOnAnotherMachine === true) return;
    const childIds = childIdsByParentId.get(parent.id);
    if (!childIds || childIds.size < 2) return;
    const { children, parentHasWakingUnread, firstChildId, hasPlacedChild } = collectTreeState(childIds, deps);
    if (hasPlacedChild || firstChildId === null) return;
    const note = evaluateIdleTreeDeadlock({
      parentState: parent.state,
      parentHasWakingUnread,
      children,
      lastRecoveryAt: lastRecoveryAtByParent.get(parent) ?? null,
      nowMs: deps.now(),
    });
    if (note === null) return;
    lastRecoveryAtByParent.set(parent, deps.now());
    deps.postRecoveryNote(firstChildId, note);
  }

  return { trackChild, untrackChild, checkAgentSend, checkParentTree };
}

