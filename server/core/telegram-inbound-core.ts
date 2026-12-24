import { createHash } from 'node:crypto';
import { isRecord } from '../../shared/coerce.ts';
import { SESSION_REPLY_LIMITS } from '../../shared/contracts/machines.ts';
import type { SessionReplyRequest } from '../../shared/contracts/machines.ts';
import { remoteRowOf } from '../../shared/session-link.ts';

const TAG_TOKEN_CHARS = 8;
const LINKED_TAG_TOKEN_CHARS = 16;
const SESSION_TAG_PATTERN = /\[gv:([0-9a-f]{16}|[0-9a-f]{8})(?:\.([0-9a-f]{8}))?\]/g;

interface ReplyTag {
  sessionToken: string;
  askToken: string | null;
}

interface InboundMessage {
  tags: ReplyTag[];
  text: string;
}

interface ParsedUpdate {
  updateId: number;
  message: InboundMessage | null;
}

interface RoutableSession {
  id: string;
  name: string;
}

type InboundRoute = { kind: 'session'; session: RoutableSession; reply: SessionReplyRequest } | { kind: 'reply'; text: string };

function sessionTagFor(sessionId: string, askId: string | null = null): string {
  const sessionToken = sessionTokenOf(sessionId);
  if (askId === null) return `[gv:${sessionToken}]`;
  return `[gv:${sessionToken}.${tagTokenOf(askId)}]`;
}

function tagTokenOf(id: string, chars = TAG_TOKEN_CHARS): string {
  return createHash('sha256').update(id).digest('hex').slice(0, chars);
}

function sessionTokenOf(sessionId: string): string {
  return tagTokenOf(sessionId, remoteRowOf(sessionId) === null ? TAG_TOKEN_CHARS : LINKED_TAG_TOKEN_CHARS);
}

function withoutSessionTags(text: string): string {
  return text.replaceAll('[gv:', '[gv ');
}

function replyTagsIn(text: string): ReplyTag[] {
  const tagsByText = new Map([...text.matchAll(SESSION_TAG_PATTERN)].map((match) => [match[0], { sessionToken: match[1], askToken: match[2] ?? null }]));
  return [...tagsByText.values()];
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isOperatorDirectMessage(message: Record<string, unknown>, allowedChatId: string): boolean {
  if (allowedChatId.length === 0 || !isRecord(message.chat) || message.chat.type !== 'private' || !isRecord(message.from)) return false;
  const chatId = message.chat.id;
  const senderId = message.from.id;
  if (typeof chatId !== 'number' || typeof senderId !== 'number') return false;
  return String(chatId) === allowedChatId && String(senderId) === allowedChatId;
}

function parseInboundUpdate(update: unknown, allowedChatId: string): ParsedUpdate | null {
  if (!isRecord(update) || typeof update.update_id !== 'number' || !Number.isSafeInteger(update.update_id)) return null;
  const updateId = update.update_id;
  const message = update.message;
  if (!isRecord(message) || !isOperatorDirectMessage(message, allowedChatId)) return { updateId, message: null };
  const ownText = textOf(message.text).trim();
  if (ownText.length === 0) return { updateId, message: null };
  const repliedTo = isRecord(message.reply_to_message) ? textOf(message.reply_to_message.text) : '';
  const ownTags = replyTagsIn(ownText);
  const tags = ownTags.length > 0 ? ownTags : replyTagsIn(repliedTo);
  const text = ownText.replace(SESSION_TAG_PATTERN, '').trim().slice(0, SESSION_REPLY_LIMITS.textChars);
  return { updateId, message: { tags, text } };
}

function unmatchedText(sessionToken: string, awayMachineNames: readonly string[]): string {
  if (sessionToken.length === TAG_TOKEN_CHARS || awayMachineNames.length === 0) return `No live session here matches [gv:${sessionToken}].`;
  return `No session of a linked machine matches [gv:${sessionToken}], so nothing was sent. Not connected now: ${awayMachineNames.join(', ')}.`;
}

function routeInbound(message: InboundMessage, sessions: readonly RoutableSession[], awayMachineNames: readonly string[]): InboundRoute {
  if (message.tags.length !== 1) {
    return { kind: 'reply', text: 'Reply to an alert from one session, or start the message with its [gv:...] tag, so Glimmervoid knows where to send it.' };
  }
  const [{ sessionToken, askToken }] = message.tags;
  const matches = sessions.filter((session) => sessionTokenOf(session.id) === sessionToken);
  if (matches.length !== 1) return { kind: 'reply', text: unmatchedText(sessionToken, awayMachineNames) };
  const [session] = matches;
  if (message.text.length === 0) return { kind: 'reply', text: `Nothing to send to ${withoutSessionTags(session.name)}. ${sessionTagFor(session.id)}` };
  return { kind: 'session', session, reply: { text: message.text, askToken } };
}

export { parseInboundUpdate, routeInbound, sessionTagFor, tagTokenOf, withoutSessionTags };
export type { InboundRoute, RoutableSession };
