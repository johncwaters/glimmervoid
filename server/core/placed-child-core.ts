import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import type { ChildMessage, ChildNewsFrame } from '../../shared/contracts/machines.ts';
import { withdrawUnreadNote } from './child-channel-core.ts';
import type { AgentChannel } from './child-channel-core.ts';
import type { ChannelEntry } from './mailbox-core.ts';

const MESSAGE_BURST = 60;
const MESSAGES_PER_SECOND = 1;

interface MessageAllowance {
  available: number;
  countedAtMs: number;
}

interface NewsProgress {
  lastSeq: number;
  machineDroppedCount: number;
  noteTextBySeq: ReadonlyMap<number, string>;
  allowance: MessageAllowance;
}

interface AcceptedNews {
  progress: NewsProgress;
  entry: ChannelEntry | null;
  missedCount: number;
  withdrawnTexts: string[];
}

interface MailboxNews {
  messages: ChildMessage[];
  relayed: RelayedNews;
}

interface RelayedNews {
  lastSeq: number;
  unreadSeqs: readonly number[];
  withdrawnSeqs: readonly number[];
  droppedCount: number;
}

const NOTHING_RELAYED: RelayedNews = { lastSeq: 0, unreadSeqs: [], withdrawnSeqs: [], droppedCount: 0 };

function lineForMachine(text: string, maxChars: number): string {
  return text.replace(/[\p{Cc}\p{Cs}\s]+/gu, ' ').trim().slice(0, maxChars).replace(/\p{Cs}$/u, '');
}

function newsProgressAt(nowMs: number): NewsProgress {
  return { lastSeq: 0, machineDroppedCount: 0, noteTextBySeq: new Map(), allowance: { available: MESSAGE_BURST, countedAtMs: nowMs } };
}

function refilledAllowance({ available, countedAtMs }: MessageAllowance, nowMs: number): MessageAllowance {
  const elapsedSeconds = Math.max(0, nowMs - countedAtMs) / 1000;
  return { available: Math.min(MESSAGE_BURST, available + elapsedSeconds * MESSAGES_PER_SECOND), countedAtMs: nowMs };
}

function entryFromMachine({ author, text, at, wakes, stopReason }: ChildMessage, machineName: string, nowMs: number): ChannelEntry {
  return {
    author,
    text: author === 'glimmervoid' ? `Glimmervoid on ${machineName}: ${text}` : text,
    at: Math.min(at, nowMs),
    wakes,
    ...(stopReason === undefined ? {} : { stopReason }),
  };
}

function withLatestNotes(noteTextBySeq: ReadonlyMap<number, string>): ReadonlyMap<number, string> {
  return new Map([...noteTextBySeq].slice(-CHILD_MESSAGE_LIMITS.withdrawnSeqs));
}

function acceptNews(progress: NewsProgress, { message, withdrawnSeqs, droppedCount, oldestUnreadSeq }: ChildNewsFrame, machineName: string, nowMs: number): AcceptedNews {
  const noteTextBySeq = new Map(progress.noteTextBySeq);
  const withdrawnTexts = withdrawnSeqs.flatMap((seq) => {
    const noteText = noteTextBySeq.get(seq);
    noteTextBySeq.delete(seq);
    return noteText === undefined ? [] : [noteText];
  });
  if (message === null || message.seq <= progress.lastSeq) return { progress: { ...progress, noteTextBySeq }, entry: null, missedCount: 0, withdrawnTexts };
  const evictedUnheardCount = Math.max(0, oldestUnreadSeq - progress.lastSeq - 1);
  const missedCount = Math.min(evictedUnheardCount, Math.max(0, droppedCount - progress.machineDroppedCount));
  const allowance = refilledAllowance(progress.allowance, nowMs);
  const counted = { lastSeq: message.seq, machineDroppedCount: droppedCount };
  if (allowance.available < 1) return { progress: { ...counted, noteTextBySeq, allowance }, entry: null, missedCount: missedCount + 1, withdrawnTexts };
  const entry = entryFromMachine(message, machineName, nowMs);
  if (entry.author === 'glimmervoid') noteTextBySeq.set(message.seq, entry.text);
  return {
    progress: { ...counted, noteTextBySeq: withLatestNotes(noteTextBySeq), allowance: { ...allowance, available: allowance.available - 1 } },
    entry, missedCount, withdrawnTexts,
  };
}

function readThroughSeqOf({ lastSeq }: NewsProgress, unreadMachineSeqs: Iterable<number>): number {
  return Math.min(lastSeq, ...[...unreadMachineSeqs].map((seq) => seq - 1));
}

function withNewsApplied(channel: AgentChannel, { missedCount, withdrawnTexts }: AcceptedNews): AgentChannel {
  const withdrawn = withdrawnTexts.reduce((current, noteText) => withdrawUnreadNote(current, 'toParent', noteText), channel);
  return { ...withdrawn, toParent: { ...withdrawn.toParent, droppedCount: withdrawn.toParent.droppedCount + missedCount } };
}

function mailboxNewsSince({ unread, nextSeq, droppedCount }: AgentChannel['toParent'], relayed: RelayedNews): MailboxNews {
  const unreadSeqs = unread.map(({ seq }) => seq);
  const evictedCount = droppedCount - relayed.droppedCount;
  const newlyWithdrawnSeqs = relayed.unreadSeqs.filter((seq) => !unreadSeqs.includes(seq)).slice(evictedCount);
  return {
    messages: unread.filter(({ seq }) => seq > relayed.lastSeq).map(messageOf),
    relayed: { lastSeq: nextSeq - 1, unreadSeqs, withdrawnSeqs: [...relayed.withdrawnSeqs, ...newlyWithdrawnSeqs].slice(-CHILD_MESSAGE_LIMITS.withdrawnSeqs), droppedCount },
  };
}

function messageOf({ seq, author, text, at, wakes, stopReason }: AgentChannel['toParent']['unread'][number]): ChildMessage {
  return {
    seq,
    author: author === 'child' ? 'child' : 'glimmervoid',
    text: text.slice(0, CHILD_MESSAGE_LIMITS.textChars),
    at,
    wakes,
    ...(stopReason === undefined ? {} : { stopReason }),
  };
}

export { NOTHING_RELAYED, acceptNews, lineForMachine, mailboxNewsSince, messageOf, newsProgressAt, readThroughSeqOf, withNewsApplied };
export type { NewsProgress, RelayedNews };
