import { randomUUID } from 'node:crypto';
import { TERMINAL_PROMPT_MAX_OPTIONS, TERMINAL_PROMPT_SUMMARY_MAX_CHARS } from '../shared/contracts/terminal-prompt.ts';
import type { TerminalPrompt, TerminalPromptAnswer } from '../shared/contracts/terminal-prompt.ts';
import type { TerminalPromptKeys } from './adapters/index.ts';
import { agentKeyOf, asksForSecret, claudeApprovalFor, isPromptRaisingHookEvent, isSameToolCall, MAIN_AGENT_KEY, parseClaudePermissionRequest, TOOL_RESULT_HOOK_EVENTS } from './core/claude-approval-core.ts';
import type { ClaudePermissionRequest } from './core/claude-approval-core.ts';
import { isSelfWakePrompt } from './core/task-title-core.ts';
import { isRecord } from '../shared/coerce.ts';

const ANSWER_KEY_GAP_MS = 400;

interface TerminalPromptPort {
  isWaiting(): boolean;
  isHeldElsewhere(): boolean;
  emitChange(prompt: TerminalPrompt | null): void;
  typeKey(key: string): void;
  endWait(lastKey: string): void;
}

interface SessionTerminalPromptOptions {
  keys: () => TerminalPromptKeys | null;
  port: TerminalPromptPort;
}

interface OpenTerminalAsks {
  calls: readonly ClaudePermissionRequest[];
  hasUnreadablePrompt: boolean;
  isAnswerable: boolean;
}

interface SessionTerminalPrompt {
  current(): TerminalPrompt | null;
  announce(): void;
  noteAsked(payload: unknown): void;
  openAsks(): OpenTerminalAsks;
  restoreOpenAsks(asks: OpenTerminalAsks): void;
  noteHookEvent(event: string, payload: Record<string, unknown>): void;
  noteOperatorKeystroke(): void;
  noteWaitingLeft(cause: string): void;
  answer(promptId: string, answer: TerminalPromptAnswer): boolean;
}

function permissionPromptOf({ toolName, toolInput }: ClaudePermissionRequest, subjectField: string, promptId: string): TerminalPrompt | null {
  const subject = toolInput[subjectField];
  if (typeof subject !== 'string' || subject.trim().length === 0) return null;
  const summary = `${toolName}: ${subject}`;
  return summary.length > TERMINAL_PROMPT_SUMMARY_MAX_CHARS ? null : { kind: 'permission', promptId, summary };
}

function questionPromptOf(request: ClaudePermissionRequest, promptId: string): TerminalPrompt | null {
  if (asksForSecret(request)) return null;
  const { questions = [], isSummaryTruncated } = claudeApprovalFor(request, promptId);
  if (isSummaryTruncated || questions.length !== 1) return null;
  const [{ question, options, multiSelect }] = questions;
  if (multiSelect || options.length === 0 || options.length > TERMINAL_PROMPT_MAX_OPTIONS || options.some(({ preview }) => preview !== '')) return null;
  return { kind: 'question', promptId, question, options: options.map(({ label }) => label) };
}

function promptOf(keys: TerminalPromptKeys, request: ClaudePermissionRequest): TerminalPrompt | null {
  const promptId = randomUUID();
  if (request.toolName === keys.questionToolName) return questionPromptOf(request, promptId);
  const subjectField = Object.hasOwn(keys.permissionSubjectByToolName, request.toolName) ? keys.permissionSubjectByToolName[request.toolName] : null;
  return subjectField === null ? null : permissionPromptOf(request, subjectField, promptId);
}

function keysOf(keys: TerminalPromptKeys, prompt: TerminalPrompt, answer: TerminalPromptAnswer): readonly string[] | null {
  if (prompt.kind === 'permission') return answer.kind === 'approve' || answer.kind === 'deny' ? keys[answer.kind] : null;
  if (answer.kind === 'close') return keys.close;
  if (answer.kind !== 'option' || prompt.options[answer.optionIndex] !== answer.label) return null;
  return [...keys.openOptions, String(answer.optionIndex + 1)];
}

function isEchoOfPermissionRequest(payload: unknown): boolean {
  return isRecord(payload) && payload.notification_type === 'permission_prompt';
}

function doesEndAllWork(event: string, payload: Record<string, unknown>): boolean {
  if (event === 'sessionend') return true;
  if (event === 'sessionstart') return payload.source !== 'compact';
  return event === 'userpromptsubmit' && !isSelfWakePrompt(payload.prompt);
}

function doesEndAgentStep(event: string, payload: Record<string, unknown>): boolean {
  if (event === 'preinvocation') return payload.isForeignConversation !== true;
  return event === 'stop' || event === 'stopfailure' || event === 'subagentstop';
}

function isCall(call: ClaudePermissionRequest | null, { toolName, toolInput, agentKey }: ClaudePermissionRequest): boolean {
  return call !== null && call.agentKey === agentKey && isSameToolCall(call, { tool_name: toolName, tool_input: toolInput });
}

function isResultOf(call: ClaudePermissionRequest, payload: Record<string, unknown>, answerKeys: TerminalPromptKeys | null): boolean {
  if (call.toolName !== answerKeys?.questionToolName) return isSameToolCall(call, payload);
  return !answerKeys.doesAgentWorkWhileAsking && payload.tool_name === call.toolName;
}

export function createSessionTerminalPrompt({ keys, port }: SessionTerminalPromptOptions): SessionTerminalPrompt {
  let openCalls: readonly ClaudePermissionRequest[] = [];
  let isUnreadablePromptOpen = false;
  let settledCall: ClaudePermissionRequest | null = null;
  let answerablePrompt: TerminalPrompt | null = null;
  let interruptionCount = 0;

  const current = () => (port.isHeldElsewhere() ? null : answerablePrompt);
  const announce = () => port.emitChange(current());

  function setPrompt(next: TerminalPrompt | null): void {
    if (next === answerablePrompt) return;
    answerablePrompt = next;
    announce();
  }

  function noteUnreadablePrompt(payload: unknown): void {
    if (isUnreadablePromptOpen || (openCalls.length > 0 && isEchoOfPermissionRequest(payload))) return;
    isUnreadablePromptOpen = true;
    interruptionCount += 1;
    setPrompt(null);
  }

  function noteAsked(payload: unknown): void {
    const request = parseClaudePermissionRequest(payload);
    if (!request) { noteUnreadablePrompt(payload); return; }
    if (openCalls.some((call) => isCall(call, request)) || isCall(settledCall, request)) return;
    const isOnlyPrompt = openCalls.length === 0 && !isUnreadablePromptOpen;
    const answerKeys = keys();
    openCalls = [...openCalls, request];
    interruptionCount += 1;
    setPrompt(isOnlyPrompt && answerKeys ? promptOf(answerKeys, request) : null);
  }

  function restoreOpenAsks({ calls, hasUnreadablePrompt, isAnswerable }: OpenTerminalAsks): void {
    isUnreadablePromptOpen = hasUnreadablePrompt;
    for (const { toolName, toolInput, agentKey } of calls) noteAsked({ tool_name: toolName, tool_input: toolInput, agent_id: agentKey === MAIN_AGENT_KEY ? null : agentKey });
    if (!isAnswerable) setPrompt(null);
  }

  function settleCallsOf(event: string, payload: Record<string, unknown>): void {
    const agentKey = agentKeyOf(payload);
    if (doesEndAllWork(event, payload)) openCalls = [];
    if (doesEndAgentStep(event, payload)) openCalls = openCalls.filter((call) => call.agentKey !== agentKey);
    if (doesEndAllWork(event, payload) || (agentKey === MAIN_AGENT_KEY && doesEndAgentStep(event, payload))) isUnreadablePromptOpen = false;
    if (!TOOL_RESULT_HOOK_EVENTS.has(event)) return;
    openCalls = openCalls.filter((call) => call.agentKey !== agentKey || !isResultOf(call, payload, keys()));
  }

  function noteHookEvent(event: string, payload: Record<string, unknown>): void {
    if (isPromptRaisingHookEvent(event)) return;
    settledCall = null;
    settleCallsOf(event.toLowerCase(), payload);
    if (!port.isWaiting()) setPrompt(null);
  }

  function noteWaitingLeft(cause: string): void {
    setPrompt(null);
    const openPromptCount = openCalls.length + (isUnreadablePromptOpen ? 1 : 0);
    if (cause !== 'user_input' || openPromptCount !== 1) return;
    settledCall = openCalls[0] ?? null;
    openCalls = [];
    isUnreadablePromptOpen = false;
  }

  async function typeKeys(answerKeys: readonly string[], answeredCall: ClaudePermissionRequest): Promise<void> {
    const interruptionsBeforeAnswer = interruptionCount;
    for (const [keyIndex, key] of answerKeys.entries()) {
      if (keyIndex > 0) await new Promise<void>((resolve) => { setTimeout(resolve, ANSWER_KEY_GAP_MS); });
      if (!port.isWaiting() || interruptionCount !== interruptionsBeforeAnswer) return;
      port.typeKey(key);
    }
    openCalls = openCalls.filter((call) => call !== answeredCall);
    port.endWait(answerKeys[answerKeys.length - 1]);
  }

  function answerPrompt(promptId: string, answer: TerminalPromptAnswer): boolean {
    const prompt = current();
    const agentKeys = keys();
    const [answeredCall] = openCalls;
    if (!agentKeys || !answeredCall || !port.isWaiting() || prompt?.promptId !== promptId) return false;
    const answerKeys = keysOf(agentKeys, prompt, answer);
    if (answerKeys === null) return false;
    settledCall = answeredCall;
    setPrompt(null);
    void typeKeys(answerKeys, answeredCall);
    return true;
  }

  return {
    current,
    announce,
    noteAsked,
    openAsks: () => ({ calls: openCalls, hasUnreadablePrompt: isUnreadablePromptOpen, isAnswerable: answerablePrompt !== null }),
    restoreOpenAsks,
    noteHookEvent,
    noteOperatorKeystroke: () => {
      interruptionCount += 1;
      setPrompt(null);
    },
    noteWaitingLeft,
    answer: answerPrompt,
  };
}
