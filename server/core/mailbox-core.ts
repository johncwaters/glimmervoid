import type { ChildStopReason } from '../../shared/contracts/session.ts';

const MAX_UNREAD_ENTRIES = 50;
const READ_PAGE_CHARS = 8000;

type ChannelAuthor = 'parent' | 'child' | 'sibling' | 'peer' | 'glimmervoid';

interface ChannelEntry {
  author: ChannelAuthor;
  text: string;
  at: number;
  wakes: boolean;
  stopReason?: ChildStopReason;
}

interface StoredChannelEntry extends ChannelEntry {
  seq: number;
  readOffset: number;
}

interface Mailbox {
  unread: readonly StoredChannelEntry[];
  nextSeq: number;
  droppedCount: number;
}

interface DrainedChannelEntry {
  author: ChannelAuthor;
  text: string;
  at: number;
  stopReason?: ChildStopReason;
  truncated?: boolean;
  offset?: number;
  totalChars?: number;
  remainingChars?: number;
}

interface DrainedMailboxPage {
  entries: readonly DrainedChannelEntry[];
  droppedCount: number;
  nextCursor: string | null;
}

interface MailboxCursor {
  seq: number;
  offset: number;
}

const EMPTY_MAILBOX: Mailbox = Object.freeze({ unread: Object.freeze([]), nextSeq: 1, droppedCount: 0 });

function matchesMailboxCursor(mailbox: Mailbox, cursor: MailboxCursor): boolean {
  const head = mailbox.unread[0];
  if (!head) return false;
  return head.seq === cursor.seq && head.readOffset === cursor.offset;
}

function postToMailbox(mailbox: Mailbox, entry: ChannelEntry): Mailbox {
  const storedEntry: StoredChannelEntry = { ...entry, seq: mailbox.nextSeq, readOffset: 0 };
  const unread = [...mailbox.unread, storedEntry];
  const overflowCount = Math.max(0, unread.length - MAX_UNREAD_ENTRIES);
  return { unread: unread.slice(overflowCount), nextSeq: mailbox.nextSeq + 1, droppedCount: mailbox.droppedCount + overflowCount };
}

function quietMailbox(mailbox: Mailbox, throughSeq?: number): Mailbox {
  return { ...mailbox, unread: mailbox.unread.map((entry) => (throughSeq === undefined || entry.seq <= throughSeq ? { ...entry, wakes: false } : entry)) };
}

function highestWakingSeq(mailbox: Mailbox): number {
  return mailbox.unread.reduce((maxSeq, entry) => (entry.wakes && entry.seq > maxSeq ? entry.seq : maxSeq), 0);
}

function hasWakingUnread(mailbox: Mailbox): boolean {
  return mailbox.unread.some((entry) => entry.wakes);
}

function drainMailboxPage(mailbox: Mailbox, cursorAt: (seq: number, offset: number) => string, pageChars = READ_PAGE_CHARS): { mailbox: Mailbox; drained: DrainedMailboxPage } {
  const delivered: DrainedChannelEntry[] = [];
  let remainingBudget = pageChars;
  let index = 0;
  while (index < mailbox.unread.length) {
    const entry = mailbox.unread[index];
    const totalChars = entry.text.length;
    const startOffset = entry.readOffset;
    const unreadLength = totalChars - startOffset;
    const stopReasonField = entry.stopReason === undefined ? {} : { stopReason: entry.stopReason };
    if (unreadLength <= remainingBudget) {
      delivered.push(startOffset === 0
        ? { author: entry.author, at: entry.at, text: entry.text, ...stopReasonField }
        : { author: entry.author, at: entry.at, text: entry.text.slice(startOffset), ...stopReasonField, truncated: false, offset: startOffset, totalChars, remainingChars: 0 });
      remainingBudget -= unreadLength;
      index += 1;
      continue;
    }
    if (delivered.length > 0) break;
    const chunkLength = Math.max(1, pageChars);
    const endOffset = startOffset + chunkLength;
    const remainingChars = totalChars - endOffset;
    delivered.push({
      author: entry.author,
      at: entry.at,
      text: entry.text.slice(startOffset, endOffset),
      ...stopReasonField,
      truncated: true,
      offset: startOffset,
      totalChars,
      remainingChars,
    });
    const nextUnread = [{ ...entry, readOffset: endOffset, wakes: false }, ...mailbox.unread.slice(index + 1)];
    return {
      mailbox: { unread: nextUnread, nextSeq: mailbox.nextSeq, droppedCount: 0 },
      drained: { entries: delivered, droppedCount: mailbox.droppedCount, nextCursor: cursorAt(entry.seq, endOffset) },
    };
  }
  const remainingUnread = mailbox.unread.slice(index);
  const nextHead = remainingUnread[0];
  return {
    mailbox: { unread: remainingUnread, nextSeq: mailbox.nextSeq, droppedCount: 0 },
    drained: { entries: delivered, droppedCount: mailbox.droppedCount, nextCursor: nextHead ? cursorAt(nextHead.seq, nextHead.readOffset) : null },
  };
}

export { drainMailboxPage, EMPTY_MAILBOX, hasWakingUnread, highestWakingSeq, matchesMailboxCursor, postToMailbox, quietMailbox };
export type { ChannelEntry, DrainedMailboxPage, Mailbox };
