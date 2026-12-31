import type { ChildNewsFrame } from '../../shared/contracts/machines.ts';
import type { StoredHeldFor, StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { NOTHING_RELAYED, mailboxNewsSince, messageOf } from '../core/placed-child-core.ts';
import type { RelayedNews } from '../core/placed-child-core.ts';
import type { ChildNewsReplay } from '../machines/link-endpoint.ts';
import { isSameHome, linkKindOf } from '../machines/linked-home-requests.ts';
import type { LinkedHome } from '../machines/linked-home-requests.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { createHomeParent, endHomeParent } from './home-parent.ts';
import type { HomeParent, HomeParentFacts } from './home-parent.ts';

interface HeldChild extends LinkedHome {
  childId: string;
  parent: HomeParent | null;
  phase: 'held' | 'waiting' | 'disowned' | 'ended';
  relayed: RelayedNews;
  isWorktreeKept: boolean;
}

type HeldChildren = ReturnType<typeof createHeldChildren>;
type ChildMailbox = AgentChannel['toParent'] | undefined;

function oldestUnreadSeqOf(mailbox: ChildMailbox): number {
  return mailbox?.unread[0]?.seq ?? mailbox?.nextSeq ?? 1;
}

function newsFrame({ childId, relayed, phase, isWorktreeKept }: HeldChild, mailbox: ChildMailbox, message: ChildNewsFrame['message']): ChildNewsFrame {
  return { type: 'child-news', childId, message, withdrawnSeqs: [...relayed.withdrawnSeqs], droppedCount: mailbox?.droppedCount ?? 0, oldestUnreadSeq: oldestUnreadSeqOf(mailbox), hasEnded: phase === 'ended' && message === null, isWorktreeKept };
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

function createNewsRelay({ channelsByChildId, linkedHomes }: AgentApiRuntime) {
  const mailboxOf = ({ childId }: HeldChild): ChildMailbox => channelsByChildId.get(childId)?.toParent;

  function relayNews(held: HeldChild): void {
    const mailbox = mailboxOf(held);
    if (mailbox === undefined) return;
    const { messages, relayed } = mailboxNewsSince(mailbox, held.relayed);
    const hasNewWithdrawals = relayed.withdrawnSeqs.at(-1) !== held.relayed.withdrawnSeqs.at(-1);
    held.relayed = relayed;
    for (const message of messages) linkedHomes.send(held, newsFrame(held, mailbox, message));
    if (messages.length === 0 && hasNewWithdrawals) linkedHomes.send(held, newsFrame(held, mailbox, null));
  }

  function relayEnding(held: HeldChild): void {
    held.phase = 'ended';
    linkedHomes.send(held, newsFrame(held, mailboxOf(held), null));
  }

  function withdrawnSeqsOf(held: HeldChild): number[] {
    const mailbox = mailboxOf(held);
    return [...(mailbox === undefined ? held.relayed : mailboxNewsSince(mailbox, held.relayed).relayed).withdrawnSeqs];
  }

  return { mailboxOf, relayEnding, relayNews, withdrawnSeqsOf };
}

function createHeldChildren(runtime: AgentApiRuntime, { noteEndCause }: ChildChannels) {
  const { childRecord, listAllSessions } = runtime;
  const { mailboxOf, relayEnding, relayNews, withdrawnSeqsOf } = createNewsRelay(runtime);
  const heldByChildId = new Map<string, HeldChild>();

  function noteSettled(held: HeldChild): void {
    if (held.phase === 'disowned') {
      forget(held);
      return;
    }
    relayEnding(held);
  }

  function giveParent(held: HeldChild, facts: HomeParentFacts): HomeParent {
    const parent = createHomeParent(facts, {
      onNews: () => relayNews(held),
      onWorktreeKept: () => { held.isWorktreeKept = true; },
      onChildSettled: () => noteSettled(held),
      heldFor: () => ({ homeId: held.homeId, deviceId: held.deviceId, ...(held.linkKind === 'hand' ? { linkKind: 'hand' as const } : {}), parentName: facts.name, isWorktreeKept: held.isWorktreeKept, withdrawnSeqs: withdrawnSeqsOf(held) }),
    });
    held.parent = parent; if (held.phase === 'disowned') endHomeParent(parent);
    return parent;
  }

  function rehold({ project, parentId, toParent }: StoredSpawnedChild, { homeId, deviceId, linkKind, parentName, isWorktreeKept, withdrawnSeqs }: StoredHeldFor, phase: HeldChild['phase']): HomeParent {
    const held: HeldChild = {
      homeId, deviceId, ...(linkKind === undefined ? {} : { linkKind }), childId: project.id, parent: null, phase, isWorktreeKept,
      relayed: { ...mailboxNewsSince(toParent, NOTHING_RELAYED).relayed, withdrawnSeqs },
    };
    heldByChildId.set(project.id, held);
    return giveParent(held, { id: parentId, name: parentName, path: project.path, dangerouslySkipPermissions: project.dangerouslySkipPermissions === true, saneYolo: project.saneYolo === true });
  }

  function forget(held: HeldChild): void {
    if (heldByChildId.get(held.childId) === held) heldByChildId.delete(held.childId);
    if (held.parent === null) return;
    endHomeParent(held.parent);
    held.parent.emit('teardown');
  }

  function endForHome(held: HeldChild): void {
    if (held.phase === 'ended' || held.phase === 'waiting') {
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

  function noteReachedBy(held: HeldChild, home: LinkedHome): void {
    if (held.homeId === home.homeId && held.deviceId === home.deviceId && linkKindOf(held) === linkKindOf(home)) return;
    Object.assign(held, { homeId: home.homeId, deviceId: home.deviceId, linkKind: linkKindOf(home) === 'hand' ? 'hand' : undefined });
    childRecord.save(held.childId);
  }

  function startReplay(home: LinkedHome): ChildNewsReplay {
    for (const held of heldByChildId.values()) if (isSameHome(held, home)) noteReachedBy(held, home);
    return createReplay(() => [...heldByChildId.values()].filter((held) => isSameHome(held, home) && held.phase !== 'disowned'), mailboxOf);
  }

  return { endForHome, forget, giveParent, heldByChildId, noteSettled, rehold, startReplay };
}

export { createHeldChildren };
export type { HeldChild, HeldChildren };
