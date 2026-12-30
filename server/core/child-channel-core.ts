import { BADGE_LABELS, STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';
import { isCompactionRestoreEvent } from '../../shared/compaction-restore-events.ts';
import type { ChildStopReason, ConversationApproval } from '../../shared/contracts/session.ts';
import { agentDoneCheckIdOf } from '../../shared/contracts/verification.ts';
import type { VerificationRun } from '../../shared/contracts/verification.ts';
import { describeChildEndNote } from './agent-api-core.ts';
import type { ChildEndCause, ChildWorktree } from './agent-api-core.ts';
import { shellQuote } from '../../shared/text.ts';
import { relayNewsLine, SIBLING_MESSAGE_LINE } from '../../shared/glimmervoid-lines.ts';
import { maskSecrets, maskSecretStrings } from '../../shared/secret-patterns.ts';
import { parseClaudePermissionRequest } from '../../session/core/claude-approval-core.ts';
import { TAKEN_OVER_EVENT } from '../../session/core/state-machine.ts';

const MAX_UNREAD_ENTRIES_PER_SIDE = 50;
const READ_PAGE_CHARS = 8000;
const MAX_INLINE_QUESTION_NOTE_CHARS = 4000;
const MAX_STOP_NOTE_MESSAGE_CHARS = 2000;
const OPERATOR_TYPING_HOLD_OFF_MS = 30_000;
const WAKE_TURN_START_TIMEOUT_MS = 5000;
const CHANNEL_READ_CURSOR_PATTERN = /^([pc])\.([a-zA-Z0-9_-]+)\.(\d+)\.(\d+)$/;
const STARTUP_STATES: readonly SessionState[] = [STATES.DORMANT, STATES.INITIALIZING, STATES.STARTING];
const TURN_END_STATES: readonly SessionState[] = [STATES.IDLE, STATES.COMPLETE, STATES.WAITING];
const ENDED_STATES: readonly SessionState[] = [STATES.DONE, STATES.FAILED];

type ChannelAuthor = 'parent' | 'child' | 'sibling' | 'glimmervoid';
type ChannelSide = 'toParent' | 'toChild';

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

interface AgentChannel {
  parentId: string;
  childId: string;
  childName: string;
  toParent: Mailbox;
  toChild: Mailbox;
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

interface ChannelPageCursor {
  side: ChannelSide;
  childId: string;
  seq: number;
  offset: number;
}

interface WakeFacts {
  isRecipientBetweenTurns: boolean;
  hasUnread: boolean;
  isWakePending: boolean;
  msSinceOperatorInput: number;
  hasOperatorDraft: boolean;
}

type WakeDecision =
  | { kind: 'none' }
  | { kind: 'hold'; retryInMs: number }
  | { kind: 'wake' };

type ChildTarget = { ok: true; channel: AgentChannel } | { ok: false; error: string };

const EMPTY_MAILBOX: Mailbox = Object.freeze({ unread: Object.freeze([]), nextSeq: 1, droppedCount: 0 });

function openChannel({ parentId, childId, childName }: { parentId: string; childId: string; childName: string }): AgentChannel {
  return { parentId, childId, childName, toParent: EMPTY_MAILBOX, toChild: EMPTY_MAILBOX };
}

function formatChannelReadCursor({ side, childId, seq, offset }: ChannelPageCursor): string {
  const sideCode = side === 'toParent' ? 'p' : 'c';
  return `${sideCode}.${childId}.${seq}.${offset}`;
}

function parseChannelReadCursor(rawCursor: string): ChannelPageCursor | null {
  const match = CHANNEL_READ_CURSOR_PATTERN.exec(rawCursor);
  if (!match) return null;
  const seq = Number(match[3]);
  const offset = Number(match[4]);
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(offset) || offset < 0) return null;
  return { side: match[1] === 'p' ? 'toParent' : 'toChild', childId: match[2], seq, offset };
}

function matchesMailboxCursor(mailbox: Mailbox, cursor: ChannelPageCursor): boolean {
  const head = mailbox.unread[0];
  if (!head) return false;
  return head.seq === cursor.seq && head.readOffset === cursor.offset;
}

function postToMailbox(mailbox: Mailbox, entry: ChannelEntry): Mailbox {
  const storedEntry: StoredChannelEntry = { ...entry, seq: mailbox.nextSeq, readOffset: 0 };
  const unread = [...mailbox.unread, storedEntry];
  const overflowCount = Math.max(0, unread.length - MAX_UNREAD_ENTRIES_PER_SIDE);
  return { unread: unread.slice(overflowCount), nextSeq: mailbox.nextSeq + 1, droppedCount: mailbox.droppedCount + overflowCount };
}

function postToChannel(channel: AgentChannel, side: ChannelSide, entry: ChannelEntry): AgentChannel {
  return { ...channel, [side]: postToMailbox(channel[side], entry) };
}

function withdrawUnreadNote(channel: AgentChannel, side: ChannelSide, text: string): AgentChannel {
  const unread = channel[side].unread.filter((entry) => entry.author !== 'glimmervoid' || entry.text !== text);
  return { ...channel, [side]: { ...channel[side], unread } };
}

function quietUnread(channel: AgentChannel, side: ChannelSide, throughSeq?: number): AgentChannel {
  const unread = channel[side].unread.map((entry) => (throughSeq === undefined || entry.seq <= throughSeq ? { ...entry, wakes: false } : entry));
  return { ...channel, [side]: { ...channel[side], unread } };
}

function highestWakingSeq(mailbox: Mailbox): number {
  return mailbox.unread.reduce((maxSeq, entry) => (entry.wakes && entry.seq > maxSeq ? entry.seq : maxSeq), 0);
}

function drainChannelPage(channel: AgentChannel, side: ChannelSide, pageChars = READ_PAGE_CHARS): { channel: AgentChannel; drained: DrainedMailboxPage } {
  const mailbox = channel[side];
  if (mailbox.unread.length === 0) {
    return {
      channel: { ...channel, [side]: { unread: [], nextSeq: mailbox.nextSeq, droppedCount: 0 } },
      drained: { entries: [], droppedCount: mailbox.droppedCount, nextCursor: null },
    };
  }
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
    const nextCursor = formatChannelReadCursor({ side, childId: channel.childId, seq: entry.seq, offset: endOffset });
    return {
      channel: { ...channel, [side]: { unread: nextUnread, nextSeq: mailbox.nextSeq, droppedCount: 0 } },
      drained: { entries: delivered, droppedCount: mailbox.droppedCount, nextCursor },
    };
  }
  const remainingUnread = mailbox.unread.slice(index);
  const nextHead = remainingUnread[0];
  const nextCursor = nextHead ? formatChannelReadCursor({ side, childId: channel.childId, seq: nextHead.seq, offset: nextHead.readOffset }) : null;
  return {
    channel: { ...channel, [side]: { unread: remainingUnread, nextSeq: mailbox.nextSeq, droppedCount: 0 } },
    drained: { entries: delivered, droppedCount: mailbox.droppedCount, nextCursor },
  };
}

type ChildNameOf = (channel: AgentChannel) => string;

function matchChild(channels: readonly AgentChannel[], wanted: string, nameOf: ChildNameOf): ChildTarget | null {
  const byId = channels.find((channel) => channel.childId === wanted);
  if (byId) return { ok: true, channel: byId };
  const handles = channels.filter((channel) => channel.childName === wanted);
  const matches = handles.length ? handles : channels.filter((channel) => nameOf(channel) === wanted);
  if (matches.length > 1) return { ok: false, error: `"${wanted}" matches more than one session. Use a session id from glimmervoid sessions.` };
  return matches.length ? { ok: true, channel: matches[0] } : null;
}

function findOwnedChild(channels: readonly AgentChannel[], parentId: string, target: string, nameOf: ChildNameOf): ChildTarget {
  const wanted = target.trim();
  const owned = channels.filter((channel) => channel.parentId === parentId);
  const match = matchChild(owned, wanted, nameOf);
  if (match) return match;
  if (owned.length === 0) return { ok: false, error: 'this session owns no spawned sessions' };
  const ownedNames = owned.map((channel) => `"${nameOf(channel)}" (${channel.childId})`).join(', ');
  return { ok: false, error: `${wanted} is not a session this one spawned; its spawned sessions are ${ownedNames}` };
}

function findSibling(channels: readonly AgentChannel[], senderChildId: string, target: string, nameOf: ChildNameOf): ChildTarget {
  const sender = channels.find((channel) => channel.childId === senderChildId);
  if (!sender) return { ok: false, error: 'only a spawned session has siblings to message' };
  const wanted = target.trim();
  const siblings = channels.filter((channel) => channel.parentId === sender.parentId && channel.childId !== senderChildId);
  const match = matchChild(siblings, wanted, nameOf);
  if (match) return match;
  if (siblings.length === 0) return { ok: false, error: 'this session has no sibling sessions spawned by the same parent' };
  const siblingNames = siblings.map((channel) => `"${nameOf(channel)}" (${channel.childId})`).join(', ');
  return { ok: false, error: `${wanted} is not a sibling of this session; its siblings are ${siblingNames}` };
}

function hasWakingUnread(mailbox: Mailbox): boolean {
  return mailbox.unread.some((entry) => entry.wakes);
}

interface TakenInTurnNotice {
  childId: string;
  side: ChannelSide;
  seqs: number[];
}

function wakingSeqsOf(mailbox: Mailbox): number[] {
  return mailbox.unread.filter((entry) => entry.wakes).map((entry) => entry.seq);
}

function wakingSideFor(channel: AgentChannel, sessionId: string): ChannelSide | null {
  if (channel.childId === sessionId && hasWakingUnread(channel.toChild)) return 'toChild';
  if (channel.parentId === sessionId && hasWakingUnread(channel.toParent)) return 'toParent';
  return null;
}

function takeSessionInTurnNotices(channels: readonly AgentChannel[], sessionId: string, { quiets }: { quiets: boolean }): { updatedChannels: AgentChannel[]; notices: string[]; taken: TakenInTurnNotice[] } {
  const updatedChannels: AgentChannel[] = [];
  const notices: string[] = [];
  const taken: TakenInTurnNotice[] = [];
  for (const channel of channels) {
    const side = wakingSideFor(channel, sessionId);
    if (side === null) continue;
    notices.push(describeWakeLine(channel, side));
    taken.push({ childId: channel.childId, side, seqs: wakingSeqsOf(channel[side]) });
    if (quiets) updatedChannels.push(quietUnread(channel, side));
  }
  return { updatedChannels, notices, taken };
}

type ChildReportPhase = 'open' | 'reported';

type ChildDoneStatus =
  | { status: 'none' | 'met' }
  | { status: 'unmet'; summary: string };

interface ChildStopClassification {
  stopReason: ChildStopReason | undefined;
  wakes: boolean;
  unfinishedReason: string | null;
}

type DoneCheckRun = Pick<VerificationRun, 'status' | 'checks' | 'sig'>;

function evaluateChildDoneStatus({ hasRequestedDone, agentDoneLines, hasOwnWorktree, hasVerification, latestRun, staleRun = null, currentWorktreeSig = null }: { hasRequestedDone: boolean; agentDoneLines: readonly { text: string; command: string }[]; hasOwnWorktree: boolean; hasVerification: boolean; latestRun: DoneCheckRun | null; staleRun?: DoneCheckRun | null; currentWorktreeSig?: string | null }): ChildDoneStatus {
  if (agentDoneLines.length === 0) return hasRequestedDone ? { status: 'unmet', summary: 'session done was never set' } : { status: 'none' };
  if (!hasOwnWorktree || !hasVerification) return { status: 'met' };
  if (latestRun === null || latestRun.status === 'running') return { status: 'unmet', summary: 'session done checks have not finished' };
  if (staleRun !== null && latestRun === staleRun) return { status: 'unmet', summary: 'session done checks have not run since the follow-up message' };
  if (currentWorktreeSig !== null && latestRun.sig !== currentWorktreeSig) return { status: 'unmet', summary: 'session done checks are stale after worktree changes' };
  const unmetLines = agentDoneLines.flatMap((line, index) => {
    const check = latestRun.checks.find((candidate) => candidate.id === agentDoneCheckIdOf(index) && candidate.command === line.command);
    if (check?.status === 'pass') return [];
    return [check ? `${line.text} (${check.status})` : `${line.text} (not run)`];
  });
  if (unmetLines.length === 0) return { status: 'met' };
  return { status: 'unmet', summary: unmetLines.join('; ') };
}

function describeUnfinishedReason(hasChildReported: boolean, doneStatus: ChildDoneStatus): string | null {
  const reasons: string[] = [];
  if (!hasChildReported) reasons.push('without reporting back');
  if (doneStatus.status === 'unmet') reasons.push(`without meeting session done (${doneStatus.summary})`);
  return reasons.length === 0 ? null : reasons.join(' and ');
}

function formatEndNoteWithUnfinishedReason(endNote: string, unfinishedReason: string | null): string {
  return unfinishedReason === null ? endNote : `${endNote} (${unfinishedReason})`;
}

function classifyChildStateStop({ state, reportPhase, doneStatus, endCause, isAsleepUntilWake }: { state: SessionState; reportPhase: ChildReportPhase; doneStatus: ChildDoneStatus; endCause: ChildEndCause | null; isAsleepUntilWake: boolean }): ChildStopClassification {
  if (endCause === 'parent-closed' || endCause === 'parent-ended') return { stopReason: undefined, wakes: false, unfinishedReason: null };
  if (state === STATES.WAITING) return { stopReason: undefined, wakes: true, unfinishedReason: null };
  const unfinishedReason = isAsleepUntilWake ? null : describeUnfinishedReason(reportPhase === 'reported', doneStatus);
  return unfinishedReason === null ? { stopReason: undefined, wakes: false, unfinishedReason: null } : { stopReason: 'lost', wakes: true, unfinishedReason };
}

function classifyChildEndStop({ cause, childState, reportPhase, doneStatus, isWorktreeKept, isAtUsageLimit = false }: { cause: ChildEndCause; childState: SessionState; reportPhase: ChildReportPhase; doneStatus: ChildDoneStatus; isWorktreeKept: boolean; isAtUsageLimit?: boolean }): ChildStopClassification {
  if (cause === 'parent-closed' || cause === 'parent-ended') return { stopReason: undefined, wakes: isWorktreeKept, unfinishedReason: null };
  const unfinishedReason = describeUnfinishedReason(reportPhase === 'reported', doneStatus);
  if (unfinishedReason !== null || childState === STATES.FAILED) return { stopReason: 'exited', wakes: true, unfinishedReason };
  return { stopReason: undefined, wakes: isWorktreeKept || isAtUsageLimit, unfinishedReason: null };
}

function buildChildEndEntry({ childName, cause, childState, reportPhase, doneStatus, worktree, hadWorktreeAtStart, isWorktreeKept, isAtUsageLimit = false, lastMessage = null, at }: { childName: string; cause: ChildEndCause; childState: SessionState; reportPhase: ChildReportPhase; doneStatus: ChildDoneStatus; worktree: ChildWorktree | null; hadWorktreeAtStart: boolean; isWorktreeKept: boolean; isAtUsageLimit?: boolean; lastMessage?: string | null; at: number }): ChannelEntry {
  const classification = classifyChildEndStop({ cause, childState, reportPhase, doneStatus, isWorktreeKept, isAtUsageLimit });
  const outcome = isWorktreeKept && worktree ? { kind: 'kept' as const, worktree } : { kind: (worktree || hadWorktreeAtStart ? 'discarded' : 'none') as 'discarded' | 'none' };
  const baseText = formatEndNoteWithUnfinishedReason(describeChildEndNote(childName, cause, outcome), classification.unfinishedReason);
  const withLimit = isAtUsageLimit && cause !== 'parent-closed' && cause !== 'parent-ended' ? `${baseText}, and its account is at its usage limit. ${usageLimitGuidance(childName)}` : baseText;
  return { author: 'glimmervoid', text: appendLastMessage(withLimit, lastMessage), at, wakes: classification.wakes, ...(classification.stopReason === undefined ? {} : { stopReason: classification.stopReason }) };
}

function shouldPostStopNote(from: SessionState, to: SessionState, event?: string): boolean {
  if (isCompactionRestoreEvent(event) || event === TAKEN_OVER_EVENT) return false;
  if (to === STATES.DORMANT) return !STARTUP_STATES.includes(from) && !ENDED_STATES.includes(from);
  if (!TURN_END_STATES.includes(to)) return false;
  return !TURN_END_STATES.includes(from) && !STARTUP_STATES.includes(from);
}

function readLastAssistantMessage(payload: Record<string, unknown>): string | null {
  const message = payload.last_assistant_message ?? payload.lastAssistantMessage;
  if (typeof message !== 'string' || !message.trim()) return null;
  return message;
}

function describeChildState(childName: string, state: SessionState): string {
  if (state === STATES.WAITING) return `${childName} is waiting on the operator at a prompt, and its card is flagged for the operator`;
  if (state === STATES.DONE) return `${childName} exited`;
  if (state === STATES.FAILED) return `${childName} failed`;
  if (state === STATES.DORMANT) return `${childName} became dormant and unreachable`;
  return `${childName} finished a turn and is ${BADGE_LABELS[state]}`;
}

const usageLimitGuidance = (childName: string): string => `If its work is unfinished, run glimmervoid accounts (session accounts) and spawn a replacement on an account with room, pointing it at the work ${childName} left; do not ask the operator which account`;

function describeChildLimit(childName: string, state: SessionState): string {
  const stopped = state === STATES.WAITING ? `${childName} stopped at the usage limit of its account` : `${describeChildState(childName, state)}, and its account is at its usage limit`;
  return `${stopped}. ${usageLimitGuidance(childName)}`;
}

function appendLastMessage(summary: string, lastMessage: string | null): string {
  if (lastMessage === null) return summary;
  const shownMessage = lastMessage.length <= MAX_STOP_NOTE_MESSAGE_CHARS
    ? lastMessage
    : `${lastMessage.slice(0, MAX_STOP_NOTE_MESSAGE_CHARS)} [truncated ${lastMessage.length - MAX_STOP_NOTE_MESSAGE_CHARS} characters]`;
  return `${summary}. Its last message:\n${shownMessage}`;
}

function describeStopNote({
  childName, state, lastMessage, isAtUsageLimit, unfinishedReason = null,
}: {
  childName: string;
  state: SessionState;
  lastMessage: string | null;
  isAtUsageLimit: boolean;
  unfinishedReason?: string | null;
}): string {
  const baseSummary = isAtUsageLimit ? describeChildLimit(childName, state) : describeChildState(childName, state);
  const summary = !isAtUsageLimit && unfinishedReason !== null ? `${baseSummary} ${unfinishedReason}` : baseSummary;
  return appendLastMessage(summary, lastMessage);
}

interface ChildToolRequest {
  toolName: string;
  input: string;
  isHeldRequest: boolean;
}

function childToolRequestOf(event: string, payload: Record<string, unknown>): ChildToolRequest | null {
  const eventKey = event.toLowerCase();
  if (eventKey !== 'permissionrequest' && eventKey !== 'pretooluse') return null;
  const request = parseClaudePermissionRequest(payload);
  if (request === null) return null;
  const command = request.toolInput.command;
  return { toolName: request.toolName, input: typeof command === 'string' ? command : toolInputLines(request.toolInput), isHeldRequest: eventKey === 'permissionrequest' };
}

function toolInputLines(toolInput: Record<string, unknown>): string {
  return Object.entries(toolInput).map(([field, value]) => `${field}: ${typeof value === 'string' ? value : JSON.stringify(maskSecretStrings(value))}`).join('\n');
}

function shownToolInput(input: string): string {
  const masked = maskSecrets(input);
  if (masked.length <= MAX_STOP_NOTE_MESSAGE_CHARS) return masked;
  return `${masked.slice(0, MAX_STOP_NOTE_MESSAGE_CHARS)} [truncated ${masked.length - MAX_STOP_NOTE_MESSAGE_CHARS} characters]`;
}

function describeWaitingRequest({ childName, agentLabel, toolRequest, isSaneYoloOn }: { childName: string; agentLabel: string; toolRequest: ChildToolRequest | null; isSaneYoloOn: boolean }): string {
  const operatorLine = `Only the operator can allow it. Steer ${childName} with glimmervoid send, or leave it to the operator.`;
  if (toolRequest === null) return [`${agentLabel} did not tell Glimmervoid what ${childName} is asked.`, operatorLine].join('\n');
  const toolLine = `${toolRequest.toolName}: ${shownToolInput(toolRequest.input)}`;
  if (!toolRequest.isHeldRequest) return [`${agentLabel} did not say which tool call it holds. Its last tool call: ${toolLine}`, operatorLine].join('\n');
  const holder = isSaneYoloOn ? `${agentLabel}'s permission prompt, with Sane YOLO on for ${childName}` : `${agentLabel}'s permission prompt`;
  return [`Asked: ${toolLine}`, `Held by ${holder}.`, operatorLine].join('\n');
}

const FREE_TEXT_OPTION_TEXT = 'answer in your own words';
const FREE_TEXT_EXAMPLE_ANSWER = '<your answer>';
const CLIPPED_LABEL_MARK = '...';

interface ClippedOptionDetail {
  questionIndex: number;
  prefix: string;
  description: string;
}

function clippedOptionDetailsOf(questions: NonNullable<ConversationApproval['questions']>): ClippedOptionDetail[] {
  return questions.flatMap((question, questionIndex) => question.options.flatMap((option, optionIndex) => {
    if (!option.description || !option.label.endsWith(CLIPPED_LABEL_MARK)) return [];
    const prefix = option.label.slice(0, -CLIPPED_LABEL_MARK.length);
    if (prefix.length === 0 || !option.description.startsWith(prefix) || option.description.length <= prefix.length) return [];
    return [{ questionIndex, prefix: `  - Option ${optionIndex + 1} (continued): ...`, description: option.description.slice(prefix.length) }];
  }));
}

function fitClippedDescriptions(questionLines: readonly string[], details: readonly ClippedOptionDetail[], budgetChars: number): string[] {
  if (details.length === 0) return [...questionLines];
  const detailsByQuestion = new Map<number, string[]>();
  let remainingChars = budgetChars;
  let remainingCount = details.length;
  for (const detail of details) {
    const lineOverhead = 1 + detail.prefix.length;
    const share = Math.floor(remainingChars / remainingCount);
    remainingCount -= 1;
    if (share <= lineOverhead) continue;
    const maxTextChars = share - lineOverhead;
    const clippedText = detail.description.length <= maxTextChars
      ? detail.description
      : maxTextChars > CLIPPED_LABEL_MARK.length
        ? `${detail.description.slice(0, maxTextChars - CLIPPED_LABEL_MARK.length)}${CLIPPED_LABEL_MARK}`
        : detail.description.slice(0, maxTextChars);
    const line = `${detail.prefix}${clippedText}`;
    const existing = detailsByQuestion.get(detail.questionIndex) ?? [];
    existing.push(line);
    detailsByQuestion.set(detail.questionIndex, existing);
    remainingChars -= 1 + line.length;
  }
  return questionLines.flatMap((line, index) => [line, ...(detailsByQuestion.get(index) ?? [])]);
}

function describeQuestionNote(childName: string, childRef: string, approval: ConversationApproval): string {
  const answerCommand = `glimmervoid answer ${childRef} ${approval.requestId}`;
  const operatorLine = `Or pass it to the operator: ${answerCommand} --operator`;
  const questions = approval.questions ?? [];
  if (approval.isSummaryTruncated || questions.length === 0) {
    return [`${childName} asks a question that cannot be answered here, being too large or having two options with the same label. Pass it to the operator: ${answerCommand} --operator`, approval.summary].join('\n');
  }
  const questionLines = questions.map((question, index) => `${index + 1}. ${question.question} [${question.options.length === 0 ? FREE_TEXT_OPTION_TEXT : question.options.map((option) => option.label).join(' | ')}]`);
  const clippedDetails = clippedOptionDetailsOf(questions);
  const fullQuestionLines = fitClippedDescriptions(questionLines, clippedDetails, Number.POSITIVE_INFINITY);
  const exampleAnswers = Object.fromEntries(questions.map((question) => [question.question, question.options[0]?.label ?? FREE_TEXT_EXAMPLE_ANSWER]));
  const fullNote = [
    `${childName} asks:`,
    ...fullQuestionLines,
    `Answer: ${answerCommand} ${shellQuote(JSON.stringify(exampleAnswers))}`,
    operatorLine,
  ].join('\n');
  if (fullNote.length <= MAX_INLINE_QUESTION_NOTE_CHARS) return fullNote;
  const compactHeader = [
    `${childName} asks the questions below.`,
    `Answer: ${answerCommand} '{"<question text>":"<option label>"}' with one entry per question, each keyed by its full text`,
    operatorLine,
  ];
  const baseCompactLength = [...compactHeader, ...questionLines].join('\n').length;
  const fittedLines = fitClippedDescriptions(questionLines, clippedDetails, Math.max(0, MAX_INLINE_QUESTION_NOTE_CHARS - baseCompactLength));
  return [...compactHeader, ...fittedLines].join('\n');
}

function describeWakeLine(channel: AgentChannel, side: ChannelSide): string {
  if (side === 'toParent') return relayNewsLine(channel.childName, channel.childId);
  return SIBLING_MESSAGE_LINE;
}

function isWakeLineAwaitingTurnStart(isRecipientBetweenTurns: boolean, msSinceSubmit: number): boolean {
  return isRecipientBetweenTurns && msSinceSubmit < WAKE_TURN_START_TIMEOUT_MS;
}

function shouldReuseWithheldWakeLine({ pastedAt, lastOperatorInputAt }: { pastedAt: number; lastOperatorInputAt: number }): boolean {
  return lastOperatorInputAt < pastedAt;
}

function decideWake(facts: WakeFacts): WakeDecision {
  if (!facts.hasUnread || facts.isWakePending) return { kind: 'none' };
  if (!facts.isRecipientBetweenTurns) return { kind: 'none' };
  if (facts.hasOperatorDraft) return { kind: 'hold', retryInMs: OPERATOR_TYPING_HOLD_OFF_MS };
  if (facts.msSinceOperatorInput < OPERATOR_TYPING_HOLD_OFF_MS) return { kind: 'hold', retryInMs: OPERATOR_TYPING_HOLD_OFF_MS - facts.msSinceOperatorInput };
  return { kind: 'wake' };
}

export {
  WAKE_TURN_START_TIMEOUT_MS, buildChildEndEntry, childToolRequestOf, classifyChildStateStop, decideWake, describeQuestionNote, describeStopNote, describeWaitingRequest, describeWakeLine, drainChannelPage, evaluateChildDoneStatus, findOwnedChild, findSibling, hasWakingUnread, highestWakingSeq,
  isWakeLineAwaitingTurnStart, matchesMailboxCursor, openChannel, parseChannelReadCursor, postToChannel, postToMailbox, quietUnread, readLastAssistantMessage, shouldPostStopNote, shouldReuseWithheldWakeLine, takeSessionInTurnNotices, withdrawUnreadNote,
};
export type { AgentChannel, ChannelEntry, ChildDoneStatus, ChildReportPhase, ChildStopClassification, ChildToolRequest, ChannelPageCursor, ChannelSide };
