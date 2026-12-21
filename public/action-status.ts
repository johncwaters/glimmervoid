import { flush } from 'solid-js';
import type { HeaderNoticeTone, InstallFailureKind, NoticeTone, ServerMessage } from '#shared/contracts/control-messages.ts';
import { COMPACT_FLOORED_AGO, elapsedText } from '#shared/display-text.ts';
import { reportNoticeShown, sendControlRequest } from './control-ws.ts';
import { queryTag } from './dom-helpers.ts';
import { mountHeaderErrorNotice } from './HeaderErrorNotice.tsx';
import type { HeaderErrorNoticeAction, HeaderErrorNoticeState } from './HeaderErrorNotice.tsx';
import { createActionStatusElement, paintActionStatusElement } from './ui/ActionStatusLine.tsx';
import type { ActionStatus, ActionStatusTone } from './ui/ActionStatusLine.tsx';
import { createSyncedSignal } from './ui/store-signal.ts';
import { NOT_CONNECTED_TEXT, REQUEST_TIMED_OUT_TEXT } from './updates-view-core.ts';
import { clock } from '#shared/clock.ts';

export type { ActionStatus, ActionStatusTone };

export const DEFAULT_REPLY_TIMEOUT_MS = 15000;

export function paintActionStatus(element: HTMLElement, tone: ActionStatusTone | null, text: string): void {
  paintActionStatusElement(element, tone, text);
}

export function createActionStatus(className = 'action-status'): ActionStatus {
  return createActionStatusElement(className);
}

export function requestFailureText(reason: unknown, timeoutMs: number): string {
  const message = reason instanceof Error ? reason.message : '';
  if (message === REQUEST_TIMED_OUT_TEXT) return `The server did not answer within ${Math.round(timeoutMs / 1000)} s.`;
  return message || NOT_CONNECTED_TEXT;
}

type StatusRequestType = 'mint-pairing-link' | 'push-test' | 'request-telemetry-deletion' | 'telegram-test';

export async function requestWithStatus(type: StatusRequestType, payload: Record<string, unknown>, status: ActionStatus, { busyText, timeoutMs = DEFAULT_REPLY_TIMEOUT_MS }: { busyText?: string; timeoutMs?: number } = {}): Promise<ServerMessage | null> {
  if (busyText) status.show('busy', busyText);
  try {
    const reply = await sendControlRequest(type, payload, { timeoutMs });
    status.clear();
    return reply;
  } catch (reason) {
    status.show('error', requestFailureText(reason, timeoutMs));
    return null;
  }
}

interface HeaderError {
  source: string;
  sessionId?: string;
  message: string;
  kind?: InstallFailureKind;
  tone?: HeaderNoticeTone;
  action?: HeaderErrorNoticeAction;
}

interface ShownHeaderError {
  source: string;
  sessionId: string | null;
  raisedAt: number;
}

const HIDDEN_HEADER_ERROR: HeaderErrorNoticeState = {
  shown: false,
  source: '',
  message: '',
  tone: 'failed',
  action: null,
  reported: undefined,
};

let shownHeaderError: ShownHeaderError | null = null;
const HEADER_ERROR_AGE_REPAINT_MS = 30_000;
let headerAgeTimer: number | null = null;
let isHeaderErrorNoticeMounted = false;
const headerErrorState = createSyncedSignal<HeaderErrorNoticeState>(HIDDEN_HEADER_ERROR);
const headerErrorMeta = createSyncedSignal('');

const NOTICE_TONE_BY_HEADER_TONE: Record<HeaderNoticeTone, NoticeTone> = {
  error: 'failed',
  warning: 'warning',
};

function ensureHeaderErrorNotice(): void {
  if (isHeaderErrorNoticeMounted) return;
  isHeaderErrorNoticeMounted = true;
  mountHeaderErrorNotice(
    queryTag(document, '#notice-stack', 'div'),
    headerErrorState,
    headerErrorMeta,
    { onDismiss: dismissHeaderStatus, onShown: reportNoticeShown },
  );
}

function headerErrorAgeText(): string {
  if (!shownHeaderError) return '';
  return elapsedText(clock.nowMs() - shownHeaderError.raisedAt, { ...COMPACT_FLOORED_AGO, justNowBelowSeconds: 60 });
}

function paintHeaderErrorAge() {
  headerErrorMeta.update(headerErrorAgeText());
}

export function reportHeaderError({ source, sessionId, message, kind, tone = 'error', action }: HeaderError) {
  ensureHeaderErrorNotice();
  shownHeaderError = { source, sessionId: sessionId ?? null, raisedAt: clock.nowMs() };
  headerAgeTimer ??= window.setInterval(paintHeaderErrorAge, HEADER_ERROR_AGE_REPAINT_MS);
  headerErrorMeta.update(headerErrorAgeText());
  headerErrorState.update({
    shown: true,
    source,
    message,
    tone: NOTICE_TONE_BY_HEADER_TONE[tone],
    action: action ?? null,
    reported: { source, ...(kind ? { kind } : {}) },
  });
  flush();
}

export function clearHeaderError(source: string, sessionId?: string) {
  if (shownHeaderError?.source !== source) return;
  if (sessionId !== undefined && shownHeaderError.sessionId !== sessionId) return;
  dismissHeaderStatus();
}

export function clearHeaderErrorsForSession(sessionId: string) {
  if (shownHeaderError?.sessionId !== sessionId) return;
  dismissHeaderStatus();
}

export function clearAllHeaderErrors() {
  dismissHeaderStatus();
}

function dismissHeaderStatus() {
  shownHeaderError = null;
  if (headerAgeTimer !== null) window.clearInterval(headerAgeTimer);
  headerAgeTimer = null;
  headerErrorMeta.update('');
  headerErrorState.update(HIDDEN_HEADER_ERROR);
  flush();
}
