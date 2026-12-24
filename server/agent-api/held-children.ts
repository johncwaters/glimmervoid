import type { ChildNewsFrame } from '../../shared/contracts/machines.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { mailboxNewsSince, messageOf } from '../core/placed-child-core.ts';
import type { RelayedNews } from '../core/placed-child-core.ts';
import type { ChildNewsReplay } from '../machines/link-endpoint.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { endHomeParent } from './home-parent.ts';
import type { HomeParent } from './home-parent.ts';

interface ChildCaller {
  deviceId: string;
  homeRunId: string;
}

interface HeldChild extends ChildCaller {
  childId: string;
  parent: HomeParent | null;
  phase: 'held' | 'disowned' | 'ended';
  relayed: RelayedNews;
  isWorktreeKept: boolean;
}

type ChildMailbox = AgentChannel['toParent'] | undefined;

function newsFrame({ childId, relayed, phase, isWorktreeKept }: HeldChild, mailbox: ChildMailbox, message: ChildNewsFrame['message']): ChildNewsFrame {
  return { type: 'child-news', childId, message, withdrawnSeqs: [...relayed.withdrawnSeqs], droppedCount: mailbox?.droppedCount ?? 0, hasEnded: phase === 'ended' && message === null, isWorktreeKept };
}

function createReplay(listHeld: () => HeldChild[], mailboxOf: (held: HeldChild) => ChildMailbox): ChildNewsReplay {
  const replayedSeqByChildId = new Map<string, number>();
  const replayedStatusByChildId = new Map<string, string>();

  function nextFrameOf(held: HeldChild): ChildNewsFrame | null {
    const mailbox = mailboxOf(held);
    const replayedSeq = replayedSeqByChildId.get(held.childId) ?? 0;
    const nextUnread = mailbox?.unread.find(({ seq }) => seq > replayedSeq);
    if (nextUnread !== undefined) {
      replayedSeqByChildId.set(held.childId, nextUnread.seq);
      return newsFrame(held, mailbox, messageOf(nextUnread));
    }
    const statusFrame = newsFrame(held, mailbox, null);
    const status = JSON.stringify(statusFrame);
    if (replayedStatusByChildId.get(held.childId) === status) return null;
    replayedStatusByChildId.set(held.childId, status);
    return statusFrame;
  }

  return {
    nextFrame: () => {
      for (const held of listHeld()) {
        const frame = nextFrameOf(held);
        if (frame !== null) return frame;
      }
      return null;
    },
    listedFrame: () => ({ type: 'children-listed', childIds: listHeld().map(({ childId }) => childId) }),
  };
}

function createHeldChildren({ channelsByChildId, listAllSessions, sendToHome }: AgentApiRuntime, { noteEndCause }: ChildChannels) {
  const heldByChildId = new Map<string, HeldChild>();
  const mailboxOf = ({ childId }: HeldChild): ChildMailbox => channelsByChildId.get(childId)?.toParent;

  function relayNews(held: HeldChild): void {
    const mailbox = mailboxOf(held);
    if (mailbox === undefined) return;
    const { messages, relayed } = mailboxNewsSince(mailbox, held.relayed);
    const hasNewWithdrawals = relayed.withdrawnSeqs.at(-1) !== held.relayed.withdrawnSeqs.at(-1);
    held.relayed = relayed;
    for (const message of messages) sendToHome(held.deviceId, newsFrame(held, mailbox, message));
    if (messages.length === 0 && hasNewWithdrawals) sendToHome(held.deviceId, newsFrame(held, mailbox, null));
  }

  function noteSettled(held: HeldChild): void {
    if (held.phase === 'disowned') {
      forget(held);
      return;
    }
    held.phase = 'ended';
    sendToHome(held.deviceId, newsFrame(held, mailboxOf(held), null));
  }

  function forget(held: HeldChild): void {
    if (heldByChildId.get(held.childId) === held) heldByChildId.delete(held.childId);
    if (held.parent === null) return;
    endHomeParent(held.parent);
    held.parent.emit('teardown');
  }

  function endForHome(held: HeldChild): void {
    if (held.phase === 'ended') {
      forget(held);
      return;
    }
    const child = listAllSessions().find(({ id }) => id === held.childId);
    if (child === undefined) {
      held.phase = 'disowned';
      if (held.parent !== null) endHomeParent(held.parent);
      return;
    }
    noteEndCause(held.childId, 'parent-ended');
    child.destroy();
  }

  function startReplay(deviceId: string, homeRunId: string): ChildNewsReplay {
    const ownHeld = () => [...heldByChildId.values()].filter((held) => held.deviceId === deviceId);
    for (const held of ownHeld().filter((held) => held.homeRunId !== homeRunId)) {
      if (held.phase === 'held') held.phase = 'disowned';
      endForHome(held);
    }
    return createReplay(() => ownHeld().filter((held) => held.homeRunId === homeRunId), mailboxOf);
  }

  return { endForHome, forget, heldByChildId, noteSettled, relayNews, startReplay };
}

export { createHeldChildren };
export type { ChildCaller, HeldChild };
