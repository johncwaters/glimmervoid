import { z } from 'zod';
import {
  CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS,
  CONVERSATION_OPTION_LABEL_MAX_CHARS,
  CONVERSATION_QUESTION_MAX_CHARS,
  CONVERSATION_TOOL_RESULT_HOOK_EVENT,
  ConversationQuestion,
} from '../../shared/contracts/session.ts';
import { HELD_HOOK_ROUTES } from '../../shared/contracts/held-hook-routes.ts';
import type { ConversationAnswers, ConversationApproval } from '../../shared/contracts/session.ts';
import type { PreToolDenyReply } from '../../shared/contracts/refocus.ts';
import { preToolDenyReply } from './pack-hook-core.ts';
import { isRecord } from '../../shared/coerce.ts';

export const MAIN_AGENT_KEY = '';
const HOLD_KEEPING_HOOK_EVENTS: ReadonlySet<string> = new Set([
  'agentstate',
  'notification',
  'permissionrequest',
  'permissionrequest-plan',
  'statusline',
  ...HELD_HOOK_ROUTES.map(({ route }) => route),
]);
export const TOOL_RESULT_HOOK_EVENTS: ReadonlySet<string> = new Set(['posttooluse', 'posttoolusefailure', CONVERSATION_TOOL_RESULT_HOOK_EVENT]);
const PermissionRequestPayload = z.object({
  tool_name: z.string().min(1).max(200),
  tool_input: z.record(z.string(), z.unknown()),
  agent_id: z.string().min(1).nullish(),
}).passthrough();

export interface ClaudePermissionRequest {
  toolName: string;
  toolInput: Record<string, unknown>;
  agentKey: string;
}

export type ClaudeHookReply = { hookSpecificOutput: { hookEventName: 'PermissionRequest'; decision: Record<string, unknown> } };

export type QuestionHoldReply = ClaudeHookReply | PreToolDenyReply;

const CLAUDE_AGENT_ID = 'claude-code';
const QUESTION_ANSWERED_PREFIX = 'Answered in Glimmervoid: ';
const QUESTION_ANSWERED_SUFFIX = '. Take these as the answers and continue without asking again.';

const QUESTION_STILL_PENDING_MESSAGE = 'Your parent session has not answered yet. Call this tool again with exactly the same questions to keep waiting for its answer.';
const QUESTION_DISMISSED_MESSAGE = 'The operator dismissed this question without answering. Stop and wait for their next message.';
const RELEASE_ON_SAME_CALL_EVENTS: ReadonlySet<string> = new Set([...TOOL_RESULT_HOOK_EVENTS, 'permissionresult']);

export function isPromptRaisingHookEvent(event: string): boolean {
  return HOLD_KEEPING_HOOK_EVENTS.has(event.toLowerCase());
}

export function agentKeyOf(payload: Record<string, unknown>): string {
  const agentId = payload.agent_id;
  return typeof agentId === 'string' && agentId.length > 0 ? agentId : MAIN_AGENT_KEY;
}

export function parseClaudePermissionRequest(payload: unknown): ClaudePermissionRequest | null {
  const parsed = PermissionRequestPayload.safeParse(payload);
  if (!parsed.success) return null;
  return {
    toolName: parsed.data.tool_name,
    toolInput: parsed.data.tool_input,
    agentKey: agentKeyOf(parsed.data),
  };
}

function inputValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function describeToolInput(toolInput: Record<string, unknown>): string {
  return Object.entries(toolInput).map(([key, value]) => `${key}: ${inputValueText(value)}`).join('\n');
}

function boundedSummary(summary: string): { summary: string; isSummaryTruncated: boolean } {
  const trimmed = summary.trim();
  return {
    summary: trimmed.slice(0, CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS),
    isSummaryTruncated: trimmed.length > CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS,
  };
}

const CLIPPED_LABEL_MARK = '...';

function optionShapeOf(option: unknown): unknown {
  if (typeof option !== 'string') return option;
  if (option.length <= CONVERSATION_OPTION_LABEL_MAX_CHARS) return { label: option };
  return { label: `${option.slice(0, CONVERSATION_OPTION_LABEL_MAX_CHARS - CLIPPED_LABEL_MARK.length)}${CLIPPED_LABEL_MARK}`, description: option.slice(0, CONVERSATION_QUESTION_MAX_CHARS) };
}

function conversationQuestionShapeOf(question: unknown): unknown {
  if (typeof question !== 'object' || question === null) return question;
  const fields: Record<string, unknown> = { ...question };
  const options = Array.isArray(fields.options) ? fields.options.map(optionShapeOf) : [];
  return { ...fields, question: fields.question ?? fields.title, options, multiSelect: fields.multiSelect ?? fields.is_multi_select };
}

function hasDistinctOptionLabels(question: ConversationQuestion): boolean {
  const labels = question.options.map((option) => option.label);
  return new Set(labels).size === labels.length;
}

function isMarkedSecret(questionField: unknown): boolean {
  if (!isRecord(questionField)) return false;
  const codexMeta = isRecord(questionField._meta) && isRecord(questionField._meta.codex) ? questionField._meta.codex : {};
  return [questionField.isSecret, questionField.is_secret, codexMeta.isSecret].includes(true);
}

export function asksForSecret(request: ClaudePermissionRequest): boolean {
  const askedQuestions: unknown[] = Array.isArray(request.toolInput.questions) ? request.toolInput.questions : [];
  return askedQuestions.some(isMarkedSecret);
}

export function claudeApprovalFor(request: ClaudePermissionRequest, requestId: string): ConversationApproval {
  const askedQuestions = Array.isArray(request.toolInput.questions) ? request.toolInput.questions.map(conversationQuestionShapeOf) : request.toolInput.questions;
  const questions = z.array(ConversationQuestion).min(1).max(4).safeParse(askedQuestions);
  if (!questions.success || !questions.data.every(hasDistinctOptionLabels)) {
    return { requestId, kind: 'question', ...boundedSummary(describeToolInput(request.toolInput)), isSummaryTruncated: true };
  }
  return { requestId, kind: 'question', summary: questions.data[0].question, isSummaryTruncated: false, questions: questions.data };
}

function questionDismissedReply(): ClaudeHookReply {
  return hookReply({ behavior: 'deny', message: QUESTION_DISMISSED_MESSAGE, interrupt: true });
}

function hookReply(decision: Record<string, unknown>): ClaudeHookReply {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

function areAnswersComplete(approval: ConversationApproval, answers: ConversationAnswers): boolean {
  const questionTexts = (approval.questions ?? []).map((question) => question.question);
  if (questionTexts.length === 0) return false;
  const answeredTexts = Object.keys(answers);
  if (answeredTexts.length !== questionTexts.length) return false;
  return questionTexts.every((text) => typeof answers[text] === 'string' && answers[text].trim().length > 0);
}

function claudeAnswerReply(request: ClaudePermissionRequest, approval: ConversationApproval, answers: ConversationAnswers): ClaudeHookReply | null {
  if (approval.isSummaryTruncated || !areAnswersComplete(approval, answers)) return null;
  return hookReply({ behavior: 'allow', updatedInput: { ...request.toolInput, answers } });
}

export function questionAnswerReply(agentId: string, request: ClaudePermissionRequest, approval: ConversationApproval, answers: ConversationAnswers): QuestionHoldReply | null {
  if (agentId === CLAUDE_AGENT_ID) return claudeAnswerReply(request, approval, answers);
  if (approval.isSummaryTruncated || !areAnswersComplete(approval, answers)) return null;
  const answeredText = (approval.questions ?? []).map((question) => `${question.question} = ${answers[question.question]}`).join('; ');
  return preToolDenyReply(agentId, `${QUESTION_ANSWERED_PREFIX}${answeredText}${QUESTION_ANSWERED_SUFFIX}`);
}

export function questionPendingReplyFor(agentId: string): QuestionHoldReply {
  return preToolDenyReply(agentId, QUESTION_STILL_PENDING_MESSAGE);
}

export function questionDismissedReplyFor(agentId: string): QuestionHoldReply {
  if (agentId === CLAUDE_AGENT_ID) return questionDismissedReply();
  return preToolDenyReply(agentId, QUESTION_DISMISSED_MESSAGE);
}

function keySortedValueOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(keySortedValueOf);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, keySortedValueOf(value[key])]));
}

export function isSameToolCall(request: ClaudePermissionRequest, payload: Record<string, unknown>): boolean {
  return payload.tool_name === request.toolName && JSON.stringify(keySortedValueOf(payload.tool_input)) === JSON.stringify(keySortedValueOf(request.toolInput));
}

export function isHoldReleasedByHookEvent(request: ClaudePermissionRequest, event: string, payload: Record<string, unknown>): boolean {
  const normalizedEvent = event.toLowerCase();
  if (HOLD_KEEPING_HOOK_EVENTS.has(normalizedEvent)) return false;
  if (normalizedEvent === 'sessionend') return true;
  if (agentKeyOf(payload) !== request.agentKey) return false;
  if (RELEASE_ON_SAME_CALL_EVENTS.has(normalizedEvent)) return isSameToolCall(request, payload);
  return !isSameToolCall(request, payload);
}
