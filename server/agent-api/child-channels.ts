import type { Session } from '../../session/sessions.ts';
import type { AgentReadReply, ConversationApproval } from '../../shared/contracts/session.ts';
import { describeKeptChildAttention } from '../core/agent-api-core.ts';
import type { ChildEndCause, ChildWorktree } from '../core/agent-api-core.ts';
import { childToolRequestOf, decideWake, describeQuestionNote, describeStopNote, describeWaitingRequest, describeWakeLine, drainChannelPage, findOwnedChild, findSibling, isWakeLineAwaitingTurnStart, WAKE_TURN_START_TIMEOUT_MS, openChannel, postToChannel, quietUnread, readLastAssistantMessage, shouldReuseWithheldWakeLine, takeSessionInTurnNotices, withdrawUnreadNote } from '../core/child-channel-core.ts';
import { hasWakingUnread, highestWakingSeq, matchesMailboxCursor, type ChannelEntry } from '../core/mailbox-core.ts';
import type { AgentChannel, ChildStopClassification, ChildToolRequest, ChannelPageCursor, ChannelSide } from '../core/child-channel-core.ts';
import { errorMessage } from '../../shared/text.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { unrefTimer, type TimerHandle } from '../../shared/timer-deps.ts';
import { SUBMIT_DELAY_MS } from '../../session/core/input-delivery-core.ts';
import { CHILD_NEWS_TURN_EVENT, WAKE_LOST_EVENT } from '../../shared/glimmervoid-lines.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import { buildLinkEndEntry, clearLinkEndedRun, glimmervoidNoteEntry, relayLostWake, relayStateStop, resolveExitDoneStatus, snapshotLinkEndedRun } from './child-done-check.ts';
import { watchChildLimit } from './child-limit-watch.ts'; import { isAsleepUntilWake } from './child-sleep.ts';
import { AGENT_LANE_TAG, type AgentApiRuntime, type ChannelLink, type ChildChannelOptions, type StoredMailboxes, type WakeLink } from './agent-api-context.ts';
import { canStartAsleep, onParentStopped, startAsleepRecipient } from './parent-stop.ts';
import { isHomeParent } from './home-parent.ts';
import type { ChildParent } from './home-parent.ts';
import { createUnreadFlags } from './unread-flags.ts'; import { createChildTreeGuardrails } from './child-tree-guardrails.ts';

type WakeLineDelivery = { when?: 'idle' | 'now' };
type StateChange = { from: SessionState; to: SessionState; event?: string };
type InTurnNoticeOrigin = { path: 'hook' | 'mcp'; via: string };
type HookEvent = { event: string; payload: Record<string, unknown> };
const recipientIdOf = (channel: AgentChannel, side: ChannelSide): string => (side === 'toChild' ? channel.childId : channel.parentId);
const recipientOf = (link: WakeLink, side: ChannelSide): ChildParent | null => (side === 'toParent' ? link.parent : link.child);

function createChildChannels(runtime: AgentApiRuntime, hasPendingWake: (childId: string) => boolean) {
  const { listAllSessions, logger, setTimeoutFn, clearTimeoutFn, now, channelsByChildId, linksByChildId, placedLinksByChildId, parentsWithChannelCleanup, sessionsWithOperatorWatch, lastOperatorInputAtBySession, childIdsToDiscard, endCauseByChildId, childRecord: { storeChannel, dropChannel, isWaiting } } = runtime;
  const { clearFlagErrorAfterSync, syncUnreadFlag } = createUnreadFlags(runtime); const guardrails = createChildTreeGuardrails({ linksByChildId, placedLinksByChildId, channelsByChildId, verification: runtime.verification, isSandboxConfigOn: runtime.config.sessionSandbox === true, isAsleepUntilWake: (childId) => isAsleepUntilWake(linksByChildId.get(childId), runtime), now, postRecoveryNote: (childId, text) => { tellParent(childId, text); } });

  const noteDoneChecked = (childId: string) => { const link = linksByChildId.get(childId); if (link) link.staleDoneRun = null; };
  function noteEndCause(childId: string, cause: ChildEndCause, hadWorktree = false): void {
    if (!endCauseByChildId.has(childId)) {
      endCauseByChildId.set(childId, cause);
      const link = linksByChildId.get(childId);
      if (link) snapshotLinkEndedRun(link, runtime.verification, runtime.config.sessionSandbox === true, hadWorktree);
    }
    if (endCauseByChildId.get(childId) === 'parent-closed') quietNewsOf(childId);
  }

  function quietNewsOf(childId: string): void {
    const channel = channelsByChildId.get(childId);
    if (!channel) return;
    if (hasWakingUnread(channel.toParent)) logger.warn(`[child-channels] parent ${channel.parentId} closed child ${childId}: its unread news no longer wakes the parent`);
    storeChannel(quietUnread(channel, 'toParent'));
    syncUnreadFlag(channel.parentId);
  }

  const wakeLinkOf = (childId: string): WakeLink | undefined => linksByChildId.get(childId) ?? placedLinksByChildId.get(childId);

  function unlink(childId: string): void {
    const link = wakeLinkOf(childId);
    if (link) { for (const timer of link.retryTimersBySide.values()) clearTimeoutFn(timer); guardrails.untrackChild(link.parent.id, childId); link.stopWatchingChild(); }
    linksByChildId.delete(childId); placedLinksByChildId.delete(childId); if (link) guardrails.checkParentTree(link.parent);
  }

  function forgetLink(childId: string): void {
    const channel = channelsByChildId.get(childId);
    unlink(childId);
    dropChannel(childId);
    if (channel) for (const sessionId of [channel.parentId, channel.childId]) syncUnreadFlag(sessionId);
    clearFlagErrorAfterSync(childId);
  }

  function forgetChannelsOf(parent: ChildParent, isReplaced: boolean): void {
    for (const [childId, channel] of channelsByChildId) {
      if (channel.parentId !== parent.id || wakeLinkOf(childId)?.parent !== parent) continue;
      if (isReplaced && isWaiting(childId)) {
        unlink(childId);
        continue;
      }
      forgetLink(childId);
    }
    clearFlagErrorAfterSync(parent.id);
  }

  function scheduleWakeRetry(childId: string, link: WakeLink, side: ChannelSide, retryInMs: number): void {
    const earlierTimer = link.retryTimersBySide.get(side);
    if (earlierTimer) clearTimeoutFn(earlierTimer);
    link.retryTimersBySide.set(side, unrefTimer(setTimeoutFn(() => {
      link.retryTimersBySide.delete(side);
      wakeRecipient(childId, side);
    }, retryInMs)));
  }

  const wakeLineSubmittedAtBySession = new WeakMap<Session, number | null>();
  const turnStartListenerBySession = new WeakMap<Session, () => void>();
  const turnStartBoundTimerBySession = new WeakMap<Session, TimerHandle>();
  const wakeWaitersBySession = new WeakMap<Session, Map<string, () => void>>();
  const withheldWakeBySession = new WeakMap<Session, { line: string; pastedAt: number; onSettled: (isSubmitted: boolean) => void; clear: () => void }>();

  function clearWithheldWake(session: Session): void {
    const entry = withheldWakeBySession.get(session);
    if (!entry) return;
    withheldWakeBySession.delete(session);
    entry.clear();
  }

  function rememberWithheldWake(session: Session, line: string, pastedAt: number, onSettled: (isSubmitted: boolean) => void): void {
    clearWithheldWake(session);
    const onCleared = () => clearWithheldWake(session);
    session.on('operator-input', onCleared);
    session.on('user-prompt', onCleared);
    session.on('exit', onCleared);
    session.on('teardown', onCleared);
    withheldWakeBySession.set(session, {
      line,
      pastedAt,
      onSettled,
      clear: () => {
        session.off('operator-input', onCleared);
        session.off('user-prompt', onCleared);
        session.off('exit', onCleared);
        session.off('teardown', onCleared);
      },
    });
  }

  function clearWakeLine(session: Session): void {
    wakeLineSubmittedAtBySession.delete(session);
    const boundTimer = turnStartBoundTimerBySession.get(session);
    if (boundTimer) clearTimeoutFn(boundTimer);
    turnStartBoundTimerBySession.delete(session);
    const turnStartListener = turnStartListenerBySession.get(session);
    if (!turnStartListener) return;
    session.off('state-change', turnStartListener);
    turnStartListenerBySession.delete(session);
  }

  function releaseWakeLine(session: Session): void {
    clearWakeLine(session);
    const waiters = wakeWaitersBySession.get(session);
    if (!waiters) return;
    wakeWaitersBySession.delete(session);
    for (const wakeWaiter of waiters.values()) wakeWaiter();
  }

  function waitForWakeLineRelease(recipient: Session, childId: string, side: ChannelSide): void {
    const waiters = wakeWaitersBySession.get(recipient) ?? new Map<string, () => void>();
    waiters.set(`${childId}:${side}`, () => wakeRecipient(childId, side));
    wakeWaitersBySession.set(recipient, waiters);
  }

  function holdWakeLineUntilTurnStart(session: Session): void {
    clearWakeLine(session);
    wakeLineSubmittedAtBySession.set(session, now());
    const turnStartListener = () => {
      if (session.isBetweenTurns()) return;
      releaseWakeLine(session);
    };
    turnStartListenerBySession.set(session, turnStartListener);
    session.on('state-change', turnStartListener);
    turnStartBoundTimerBySession.set(session, unrefTimer(setTimeoutFn(() => releaseWakeLine(session), WAKE_TURN_START_TIMEOUT_MS)));
  }

  function lastOperatorInputAtOf(session: Session): number {
    return lastOperatorInputAtBySession.get(session) ?? Number.NEGATIVE_INFINITY;
  }

  function hasOperatorDraftOf(session: Session): boolean {
    return session._driver.terminal?.output.hasOperatorDraft() ?? false;
  }

  function msSinceOperatorInputOf(session: Session): number {
    return now() - lastOperatorInputAtOf(session);
  }

  function isWakeLineInFlight(session: Session): boolean {
    const submittedAt = wakeLineSubmittedAtBySession.get(session);
    if (submittedAt === undefined) return false;
    if (submittedAt === null) return true;
    if (isWakeLineAwaitingTurnStart(session.isBetweenTurns() || session.isWaitingOnRateLimit, now() - submittedAt)) return true;
    releaseWakeLine(session);
    return wakeLineSubmittedAtBySession.has(session);
  }

  function submitWakeLine(recipient: Session, line: string, onSettled: (isSubmitted: boolean) => void, { when = 'idle' }: WakeLineDelivery = {}): boolean {
    if (isWakeLineInFlight(recipient)) return false;
    const withheld = withheldWakeBySession.get(recipient);
    if (withheld) {
      if (recipient._destroyed || !recipient.hasLivePty || (when === 'idle' && !recipient.isBetweenTurns())) return false;
      clearWithheldWake(recipient);
      if (shouldReuseWithheldWakeLine({ pastedAt: withheld.pastedAt, lastOperatorInputAt: lastOperatorInputAtOf(recipient) })) {
        recipient.write('\r');
        holdWakeLineUntilTurnStart(recipient);
        if (withheld.line !== line) {
          queueMicrotask(() => withheld.onSettled(true));
          return false;
        }
        queueMicrotask(() => onSettled(true));
        return true;
      }
    }
    const pastedAt = now();
    const delivered = recipient.deliver(line, {
      when, submit: true, origin: 'system',
      onSettled: (settlement) => {
        const isSubmitted = settlement === 'submitted';
        if (!isSubmitted) {
          if (settlement === 'withheld' && shouldReuseWithheldWakeLine({ pastedAt, lastOperatorInputAt: lastOperatorInputAtOf(recipient) })) {
            rememberWithheldWake(recipient, line, pastedAt, onSettled);
          }
          releaseWakeLine(recipient);
          onSettled(false);
          return;
        }
        holdWakeLineUntilTurnStart(recipient);
        onSettled(true);
      },
    });
    if (!delivered.ok) return false;
    wakeLineSubmittedAtBySession.set(recipient, null);
    return true;
  }

  function typeWakeLine(childId: string, link: WakeLink, channel: AgentChannel, side: ChannelSide, recipient: Session): void {
    const submittedSeq = highestWakingSeq(channel[side]);
    if (!submitWakeLine(recipient, describeWakeLine(channel, side), (isSubmitted) => {
      link.pendingWakeSides.delete(side);
      if (!isSubmitted) return;
      if (side === 'toParent') recipient.emit(CHILD_NEWS_TURN_EVENT);
      const current = channelsByChildId.get(childId);
      if (!current) return;
      storeChannel(quietUnread(current, side, submittedSeq));
      logger.warn(`[child-channels] wake line submitted to ${recipient.id}: child ${childId} ${side} quieted through seq ${submittedSeq}`);
      syncUnreadFlag(recipientIdOf(current, side));
    })) {
      if (isWakeLineInFlight(recipient)) {
        waitForWakeLineRelease(recipient, childId, side);
        return;
      }
      scheduleWakeRetry(childId, link, side, SUBMIT_DELAY_MS);
      return;
    }
    link.pendingWakeSides.add(side);
  }

  const budgetHeldWakeKeys = new Set<string>();

  function resumeAsleepRecipient(childId: string, link: WakeLink, channel: AgentChannel, side: ChannelSide, recipient: Session): void {
    if (runtime.budgetHoldReason?.() != null) {
      budgetHeldWakeKeys.add(`${side}:${childId}`);
      return;
    }
    const submittedSeq = highestWakingSeq(channel[side]);
    const resumePrompt = describeWakeLine(channel, side);
    const isStillWanted = () => !recipient._destroyed && recipient.state === STATES.DORMANT && recipient._startPending === null;
    link.pendingWakeSides.add(side);
    runtime.spawnGate.run(() => startAsleepRecipient(recipient, resumePrompt, isStillWanted), { claimant: recipient })
      .then((outcome) => {
        link.pendingWakeSides.delete(side);
        if (outcome === 'not-wanted' || outcome === 'started-from-brief') {
          wakeRecipient(childId, side);
          return;
        }
        if (outcome === 'start-failed') return;
        if (side === 'toParent') recipient.emit(CHILD_NEWS_TURN_EVENT);
        const current = channelsByChildId.get(childId);
        if (!current) return;
        storeChannel(quietUnread(current, side, submittedSeq));
        logger.warn(`[child-channels] resumed ${recipient.id} with a wake: child ${childId} ${side} quieted through seq ${submittedSeq}`);
        syncUnreadFlag(recipientIdOf(current, side));
      }, (error: unknown) => {
        link.pendingWakeSides.delete(side);
        logger.warn(`[child-channels] resuming ${recipient.id} for a channel message failed: ${errorMessage(error)}`);
      });
  }

  function noteBudgetHoldReleased(): void {
    const heldKeys = [...budgetHeldWakeKeys];
    budgetHeldWakeKeys.clear();
    for (const heldKey of heldKeys) {
      const [side, childId] = heldKey.split(':') as [ChannelSide, string];
      wakeRecipient(childId, side);
    }
  }

  function wakeRecipient(childId: string, side: ChannelSide): void {
    const link = wakeLinkOf(childId);
    const channel = channelsByChildId.get(childId);
    if (!link || !channel) return;
    const recipient = recipientOf(link, side);
    if (recipient === null || recipient._destroyed) return;
    if (isHomeParent(recipient)) {
      recipient.onNews();
      return;
    }
    if (isWakeLineInFlight(recipient) && !link.pendingWakeSides.has(side)) {
      waitForWakeLineRelease(recipient, childId, side);
      return;
    }
    if (recipient.state === STATES.DORMANT) {
      if (canStartAsleep(runtime.config, recipient) && hasWakingUnread(channel[side]) && !link.pendingWakeSides.has(side)) resumeAsleepRecipient(childId, link, channel, side, recipient);
      return;
    }
    const decision = decideWake({
      isRecipientBetweenTurns: recipient.isBetweenTurns(),
      hasUnread: hasWakingUnread(channel[side]),
      isWakePending: link.pendingWakeSides.has(side),
      msSinceOperatorInput: msSinceOperatorInputOf(recipient),
      hasOperatorDraft: hasOperatorDraftOf(recipient),
    });
    switch (decision.kind) {
      case 'none':
        return;
      case 'hold':
        scheduleWakeRetry(childId, link, side, decision.retryInMs);
        return;
      case 'wake':
        typeWakeLine(childId, link, channel, side, recipient);
        return;
    }
  }

  function watchOperatorInput(session: Session): void {
    if (sessionsWithOperatorWatch.has(session)) return;
    sessionsWithOperatorWatch.add(session);
    session.on('operator-input', () => {
      lastOperatorInputAtBySession.set(session, now());
    });
  }

  function withdrawWaitingStopNote(childId: string, link: ChannelLink): void {
    const channel = channelsByChildId.get(childId);
    if (!channel || link.waitingStopNoteText === null) return;
    const waitingStopNoteText = link.waitingStopNoteText;
    if (channel.toParent.unread.some((entry) => entry.wakes && entry.text === waitingStopNoteText)) logger.warn(`[child-channels] the waiting note from child ${childId} to parent ${channel.parentId} was withdrawn unread, replaced by its question`);
    storeChannel(withdrawUnreadNote(channel, 'toParent', waitingStopNoteText));
    link.waitingStopNoteText = null;
    syncUnreadFlag(channel.parentId);
  }

  function withdrawStateOnlyStopNote(childId: string, link: ChannelLink): void {
    const channel = channelsByChildId.get(childId);
    if (!channel || link.stateOnlyStopNoteText === null) return;
    storeChannel(withdrawUnreadNote(channel, 'toParent', link.stateOnlyStopNoteText));
    link.stateOnlyStopNoteText = null;
    syncUnreadFlag(channel.parentId);
  }

  function watchChild(link: ChannelLink, childId: string): () => void {
    let lastRelayedQuestionId: ConversationApproval['requestId'] | null = null;
    const relayQuestion = ({ conversationApproval }: { conversationApproval: ConversationApproval | null }) => {
      if (conversationApproval?.kind !== 'question' || conversationApproval.requestId === lastRelayedQuestionId) return;
      lastRelayedQuestionId = conversationApproval.requestId;
      withdrawWaitingStopNote(childId, link);
      post(childId, 'toParent', { author: 'glimmervoid', text: describeQuestionNote(link.child.name, childId, conversationApproval), at: now(), wakes: true });
    };
    const limitWatch = watchChildLimit(link.child, runtime, (text) => post(childId, 'toParent', { author: 'glimmervoid', text, at: now(), wakes: true }));
    let lastToolRequest: ChildToolRequest | null = null;
    const keepHookFacts = ({ event, payload }: HookEvent) => {
      const eventKey = event.toLowerCase();
      if (eventKey === 'stop') link.lastChildMessage = readLastAssistantMessage(payload);
      if (eventKey === 'posttooluse' || eventKey === 'posttoolusefailure') lastToolRequest = null;
      const toolRequest = childToolRequestOf(event, payload);
      if (toolRequest === null || (lastToolRequest?.isHeldRequest === true && !toolRequest.isHeldRequest)) return;
      lastToolRequest = toolRequest;
    };
    const describeStateChangeNote = (to: SessionState, unfinishedReason: string | null) => {
      const stopNote = describeStopNote({ childName: link.child.name, state: to, lastMessage: link.lastChildMessage, isAtUsageLimit: limitWatch.isStoppedByLimit(to), unfinishedReason });
      if (to !== STATES.WAITING || link.child._pendingPromptKind !== 'permission') return stopNote;
      return [stopNote, describeWaitingRequest({ childName: link.child.name, agentLabel: getAdapter(link.child.agentId)?.label ?? link.child.agentId, toolRequest: lastToolRequest, isSaneYoloOn: link.child.saneYolo })].join('\n');
    };
    const wakeBothSides = () => {
      wakeRecipient(childId, 'toParent');
      wakeRecipient(childId, 'toChild');
    };
    const postStopNote = (to: SessionState, classification: ChildStopClassification) => {
      const text = describeStateChangeNote(to, classification.unfinishedReason);
      withdrawStateOnlyStopNote(childId, link);
      post(childId, 'toParent', glimmervoidNoteEntry(text, now(), classification.wakes, classification.stopReason));
      link.stateOnlyStopNoteText = link.lastChildMessage === null ? text : null;
      link.lastChildMessage = null;
      link.waitingStopNoteText = to === STATES.WAITING ? text : null;
    };
    const relayStateChange = ({ from, to, event }: StateChange) => {
      relayStateStop(link, { from, to, event }, runtime, postStopNote);
      if (from === STATES.WAITING) lastToolRequest = null;
      wakeBothSides(); guardrails.checkParentTree(link.parent);
    };
    const relayWakeLost = () => relayLostWake(link, runtime, postStopNote);
    link.child.on(WAKE_LOST_EVENT, relayWakeLost);
    link.child.on('conversation-change', relayQuestion);
    link.child.on('hook-event', keepHookFacts);
    link.child.on('state-change', relayStateChange);
    link.child.on('turn-end-held', wakeBothSides);
    return () => {
      limitWatch.stopWatching();
      link.child.off(WAKE_LOST_EVENT, relayWakeLost);
      link.child.off('conversation-change', relayQuestion);
      link.child.off('hook-event', keepHookFacts);
      link.child.off('state-change', relayStateChange);
      link.child.off('turn-end-held', wakeBothSides);
    };
  }

  function linkToParent(childId: string, parent: ChildParent, linkedChild: Parameters<ChildParent['noteChildLinked']>[0]): () => void {
    const unlinkFromParent = parent.noteChildLinked(linkedChild);
    const wakeParent = () => wakeRecipient(childId, 'toParent');
    parent.on('state-change', wakeParent);
    parent.on('turn-end-held', wakeParent);
    if (!isHomeParent(parent)) watchOperatorInput(parent);
    if (!parentsWithChannelCleanup.has(parent)) {
      parentsWithChannelCleanup.add(parent);
      const onParentState = () => guardrails.checkParentTree(parent); parent.on('state-change', onParentState);
      parent.once('teardown', (ending?: { cause: string }) => { parent.off('state-change', onParentState); if (ending?.cause !== 'server_stopped') forgetChannelsOf(parent, ending?.cause === 'replaced'); });
    }
    return () => {
      parent.off('state-change', wakeParent);
      parent.off('turn-end-held', wakeParent);
      unlinkFromParent();
    };
  }

  function openChildChannel(parent: ChildParent, child: Session, childName: string, { hasRequestedDone = false, reportPhase = 'open', mailboxes = {} }: ChildChannelOptions = {}): () => void {
    storeChannel({ ...openChannel({ parentId: parent.id, childId: child.id, childName }), ...mailboxes });
    const link: ChannelLink = {
      parent, child, lastChildMessage: null, waitingStopNoteText: null, stateOnlyStopNoteText: null, hasRequestedDone, hasPendingWake: () => hasPendingWake(child.id), worktreeOwnership: child.hasOwnWorktree ? 'own' : 'none', reportPhase, staleDoneRun: null, endedDoneStatus: null, pendingWakeSides: new Set(), retryTimersBySide: new Map(), stopWatchingChild: () => {},
    };
    linksByChildId.get(child.id)?.stopWatchingChild();
    linksByChildId.set(child.id, link); guardrails.trackChild(parent.id, child.id);
    const stopWatching = watchChild(link, child.id);
    const unlinkFromParent = linkToParent(child.id, parent, child);
    link.stopWatchingChild = () => { stopWatching(); unlinkFromParent(); };
    watchOperatorInput(child);
    return onParentStopped(parent, () => {
      noteEndCause(child.id, 'parent-ended');
      child.destroy();
    });
  }

  function openPlacedChannel(parent: ChildParent, childId: string, childName: string, placedChild: Parameters<Session['noteChildLinked']>[0] & { readonly name?: string }, onRead: () => void, mailboxes: StoredMailboxes = {}): void {
    storeChannel({ ...openChannel({ parentId: parent.id, childId, childName }), ...mailboxes }); guardrails.trackChild(parent.id, childId);
    placedLinksByChildId.set(childId, { parent, child: null, get name() { return placedChild.name ?? childName; }, onRead, pendingWakeSides: new Set(), retryTimersBySide: new Map(), stopWatchingChild: linkToParent(childId, parent, placedChild) });
  }

  function liveSessionOf(sessionId: string): Session | null {
    return listAllSessions().find((session) => session.id === sessionId && !session._destroyed) ?? null;
  }

  function tellParent(childId: string, text: string): boolean {
    if (!channelsByChildId.has(childId)) return false;
    post(childId, 'toParent', { author: 'glimmervoid', text, at: now(), wakes: true });
    return true;
  }

  async function keepOrDiscardChildWorktree(child: Session, worktree: ChildWorktree | null, isParentRemoved: boolean): Promise<boolean> {
    const isDiscardRequested = childIdsToDiscard.delete(child.id);
    if (isDiscardRequested || isParentRemoved) child.confirmWorkspaceWorkDiscard();
    await child.releaseCheckouts();
    if (!worktree) return false;
    if (isDiscardRequested || isParentRemoved) {
      await child.discardWorktree();
      return false;
    }
    return !(await child.discardWorktreeIfClean());
  }

  async function settleChildWorktree(
    parent: ChildParent, child: Session, childName: string, startAttempt: Promise<unknown>, hadWorktreeAtStart: boolean,
  ): Promise<void> {
    try {
      await startAttempt.catch(() => {});
      await child._awaitPendingReaps();
      const worktree = child.getWorktreeCarry();
      const link = linksByChildId.get(child.id);
      const doneStatus = await resolveExitDoneStatus(child, link, worktree, hadWorktreeAtStart, runtime);
      const registeredParent = isHomeParent(parent) ? parent : listAllSessions().find((session) => session.id === parent.id);
      const isKept = await keepOrDiscardChildWorktree(child, worktree, !registeredParent);
      const cause = endCauseByChildId.get(child.id) ?? 'operator';
      endCauseByChildId.delete(child.id);
      const isWorktreeKept = Boolean(registeredParent && worktree && isKept);
      if (!isWorktreeKept && cause === 'parent-closed') return;
      if (isWorktreeKept && registeredParent && worktree) {
        logger.warn(`[${AGENT_LANE_TAG} ${childName}] kept a worktree with unpushed work: ${worktree.worktreeDir}`);
        registeredParent.raiseAttention('child-kept', describeKeptChildAttention(childName, worktree));
      }
      if (link) withdrawStateOnlyStopNote(child.id, link);
      post(child.id, 'toParent', buildLinkEndEntry({ child, childName, cause, link, doneStatus, worktree, hadWorktreeAtStart, isWorktreeKept, runtime, at: now() }));
    } catch (error) {
      logger.warn(`[${AGENT_LANE_TAG} ${childName}] could not settle the worktree: ${errorMessage(error)}`);
    }
  }

  function post(childId: string, side: ChannelSide, entry: ChannelEntry): void {
    const channel = channelsByChildId.get(childId);
    if (!channel) return;
    const link = linksByChildId.get(childId);
    if (link && side === 'toParent' && entry.author === 'child') link.reportPhase = 'reported';
    if (link && side === 'toChild' && entry.author === 'parent') { link.reportPhase = 'open'; link.endedDoneStatus = null; clearLinkEndedRun(link); link.staleDoneRun = runtime.verification?.latestRun(childId) ?? null; }
    const posted = postToChannel(channel, side, entry);
    storeChannel(posted);
    logger.warn(`[child-channels] posted to ${recipientIdOf(channel, side)}: child ${childId} ${side} seq ${posted[side].nextSeq - 1} by ${entry.author} wakes ${entry.wakes}`);
    syncUnreadFlag(recipientIdOf(channel, side));
    wakeRecipient(childId, side);
  }

  function drain(childId: string, side: ChannelSide, shouldSyncFlag = true): AgentReadReply['channels'][number] | null {
    const channel = channelsByChildId.get(childId);
    if (!channel) return null;
    const { channel: drainedChannel, drained } = drainChannelPage(channel, side);
    storeChannel(drainedChannel);
    if (side === 'toParent') placedLinksByChildId.get(childId)?.onRead();
    if (shouldSyncFlag) syncUnreadFlag(recipientIdOf(drainedChannel, side));
    const peerId = side === 'toParent' ? channel.childId : channel.parentId;
    const peerName = side === 'toParent' ? childNameOf(channel) : (wakeLinkOf(childId)?.parent.name ?? channel.parentId);
    return { sessionId: peerId, name: peerName, entries: drained.entries.map(({ author, ...entry }) => ({ from: author, ...entry })), dropped: drained.droppedCount, nextCursor: drained.nextCursor };
  }

  function drainPendingChildren(parent: Session): AgentReadReply['channels'] {
    const pages = ownedChannels(parent).filter((channel) => channel.toParent.unread.length > 0 || channel.toParent.droppedCount > 0).flatMap((channel) => drain(channel.childId, 'toParent', false) ?? []);
    if (pages.length > 0) syncUnreadFlag(parent.id);
    return pages;
  }

  function drainAtCursor(childId: string, side: ChannelSide, cursor: ChannelPageCursor): AgentReadReply['channels'][number] | null {
    const channel = channelsByChildId.get(childId);
    if (!channel || !matchesMailboxCursor(channel[side], cursor)) return null;
    return drain(childId, side);
  }

  function ownedChannels(parent: Session): AgentChannel[] {
    return [...channelsByChildId.values()].filter((channel) => channel.parentId === parent.id);
  }

  function childNameOf({ childId, childName }: AgentChannel): string {
    return linksByChildId.get(childId)?.child.name ?? placedLinksByChildId.get(childId)?.name ?? childName;
  }

  function findChildOf(parent: Session, target: string) {
    return findOwnedChild([...channelsByChildId.values()], parent.id, target, childNameOf);
  }

  function findSiblingOf(child: Session, target: string) {
    return findSibling([...channelsByChildId.values()], child.id, target, childNameOf);
  }

  function takeInTurnNotice(sessionId: string, { path, via }: InTurnNoticeOrigin): string | null {
    const quiets = path === 'hook';
    const { updatedChannels, notices, taken } = takeSessionInTurnNotices([...channelsByChildId.values()], sessionId, { quiets });
    for (const channel of updatedChannels) storeChannel(channel);
    for (const { childId, side, seqs } of taken) logger.warn(`[child-channels] in-turn notice to ${sessionId} by ${path} ${via}: child ${childId} ${side} seqs ${seqs.join(',')} ${quiets ? 'quieted' : 'left waking'}`);
    if (quiets) syncUnreadFlag(sessionId);
    return notices.length === 0 ? null : notices.join('\n');
  }

  return { quietNewsOf, syncUnreadFlag, wakeRecipient, openPlacedChannel, noteBudgetHoldReleased, noteEndCause, noteDoneChecked, forgetLink, openChildChannel, liveSessionOf, tellParent, settleChildWorktree, post, drain, drainPendingChildren, drainAtCursor, ownedChannels, findChildOf, findSiblingOf, watchOperatorInput, msSinceOperatorInputOf, hasOperatorDraftOf, isWakeLineInFlight, submitWakeLine, takeInTurnNotice, checkAgentSend: guardrails.checkAgentSend };
}

type ChildChannels = ReturnType<typeof createChildChannels>;

export { createChildChannels };
export type { ChildChannels, InTurnNoticeOrigin };
