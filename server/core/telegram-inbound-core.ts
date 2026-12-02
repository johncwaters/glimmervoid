import { createHash } from 'node:crypto';
import { isRecord } from '../../shared/coerce.ts';

const SESSION_TAG_PREFIX_CHARS = 8;
const ASK_TOKEN_CHARS = 8;
const SESSION_TAG_PATTERN = /\[gv:([A-Za-z0-9-]{1,40})(?:\.([0-9a-f]{8}))?\]/g;
const MAX_INBOUND_TEXT_CHARS = 4000;

interface ReplyTag {
  sessionPrefix: string;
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
  heldQuestion: { askId: string; question: string; optionLabels: string[] } | null;
}

type InboundRoute =
  | { kind: 'answer'; sessionId: string; askId: string; question: string; option: string }
  | { kind: 'deliver'; sessionId: string; text: string }
  | { kind: 'reply'; text: string };

function sessionTagFor(sessionId: string, askId: string | null = null): string {
  const sessionPrefix = sessionId.slice(0, SESSION_TAG_PREFIX_CHARS);
  if (askId === null) return `[gv:${sessionPrefix}]`;
  return `[gv:${sessionPrefix}.${askTokenOf(askId)}]`;
}

function askTokenOf(askId: string): string {
  return createHash('sha256').update(askId).digest('hex').slice(0, ASK_TOKEN_CHARS);
}

function withoutSessionTags(text: string): string {
  return text.replaceAll('[gv:', '[gv ');
}

function replyTagsIn(text: string): ReplyTag[] {
  const tagsByText = new Map([...text.matchAll(SESSION_TAG_PATTERN)].map((match) => [match[0], { sessionPrefix: match[1], askToken: match[2] ?? null }]));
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
  const text = ownText.replace(SESSION_TAG_PATTERN, '').trim().slice(0, MAX_INBOUND_TEXT_CHARS);
  return { updateId, message: { tags, text } };
}

function matchedOption(text: string, optionLabels: readonly string[]): string | null {
  const wanted = text.trim().toLowerCase();
  const byNumber = /^\d+$/.test(wanted) ? optionLabels[Number(wanted) - 1] : undefined;
  if (byNumber !== undefined) return byNumber;
  return optionLabels.find((label) => label.toLowerCase() === wanted) ?? null;
}

function optionListText(optionLabels: readonly string[]): string {
  return optionLabels.map((label, index) => `${index + 1}. ${label}`).join('\n');
}

function heldQuestionText(name: string, held: NonNullable<RoutableSession['heldQuestion']>, heldTag: string): string {
  return `${name} is waiting on a question: ${withoutSessionTags(held.question)}\nReply with one of:\n${withoutSessionTags(optionListText(held.optionLabels))}\n${heldTag}`;
}

function routeInbound(message: InboundMessage, sessions: readonly RoutableSession[]): InboundRoute {
  if (message.tags.length !== 1) {
    return { kind: 'reply', text: 'Reply to an alert from one session, or start the message with its [gv:...] tag, so Glimmervoid knows where to send it.' };
  }
  const [{ sessionPrefix, askToken }] = message.tags;
  const matches = sessions.filter((session) => session.id.startsWith(sessionPrefix));
  if (matches.length !== 1) return { kind: 'reply', text: `No live session here matches ${sessionTagFor(sessionPrefix)}.` };
  const [session] = matches;
  const tag = sessionTagFor(session.id);
  const name = withoutSessionTags(session.name);
  if (message.text.length === 0) return { kind: 'reply', text: `Nothing to send to ${name}. ${tag}` };
  const held = session.heldQuestion;
  if (held === null && askToken !== null) return { kind: 'reply', text: `${name} is no longer waiting on that question. ${tag}` };
  if (held === null) return { kind: 'deliver', sessionId: session.id, text: message.text };
  if (held.optionLabels.length === 0) return { kind: 'reply', text: `${name} is waiting on a question that needs the dashboard: ${withoutSessionTags(held.question)} ${tag}` };
  const heldTag = sessionTagFor(session.id, held.askId);
  if (askToken !== askTokenOf(held.askId)) {
    return { kind: 'reply', text: `That reply was not for the question ${name} is waiting on now, so nothing was sent. Reply to this message instead.\n${heldQuestionText(name, held, heldTag)}` };
  }
  const option = matchedOption(message.text, held.optionLabels);
  if (option === null) return { kind: 'reply', text: heldQuestionText(name, held, heldTag) };
  return { kind: 'answer', sessionId: session.id, askId: held.askId, question: held.question, option };
}

export { parseInboundUpdate, routeInbound, sessionTagFor, withoutSessionTags };
export type { InboundRoute, RoutableSession };
