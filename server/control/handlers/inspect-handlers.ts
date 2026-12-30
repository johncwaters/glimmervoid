import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { errorMessage } from '../../../shared/text.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { formatDisplayAnswerDelivery } from '../../core/display-command-core.ts';
import { formatDisplayReplyDelivery, formatPickedElementDelivery } from '../../core/display-element-picker-core.ts';
import type { ControlContext } from '../control-context.ts';
import { SESSION_GONE_TEXT, sendError } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';

function deliverPickedElement(
  context: ControlContext,
  sessionDisplays: ControlHandlerDeps['sessionDisplays'],
  message: ClientMessageOf<'session-display-pick-deliver'>,
  ws: ControlSocket,
): void {
  const session = context.findSession(message);
  if (!sessionDisplays || !session) {
    context.replyApplied(ws, message, 'session-display-pick-deliver-result', { id: message.id, ok: false, error: 'Session not found' });
    return;
  }
  if (!sessionDisplays.hasShownPage(session.id)) {
    context.replyApplied(ws, message, 'session-display-pick-deliver-result', { id: session.id, ok: false, error: 'This session has no Display page shown' });
    return;
  }
  if (!session.hasTerminal || session.ptyProcess === null) {
    context.replyApplied(ws, message, 'session-display-pick-deliver-result', { id: session.id, ok: false, error: 'Session has no live terminal' });
    return;
  }
  const formatted = formatPickedElementDelivery({
    selector: message.selector,
    tag: message.tag,
    textSnippet: message.textSnippet,
    note: message.note,
    submit: message.submit,
    deliveredSecretValues: session.deliveredSecretValues(),
  });
  const delivery = message.submit
    ? session.deliverOperatorText(formatted)
    : session.deliver(formatted, { when: 'now', submit: false });
  if (!delivery.ok) {
    const error = delivery.reason === 'not-idle' ? 'Session is busy and cannot accept input right now' : 'Session has no live terminal';
    context.replyApplied(ws, message, 'session-display-pick-deliver-result', { id: session.id, ok: false, error });
    return;
  }
  if (!message.submit) session.noteOperatorDraft();
  context.replyApplied(ws, message, 'session-display-pick-deliver-result', { id: session.id, ok: true });
}

function deliverDisplayReply(
  context: ControlContext,
  message: ClientMessageOf<'session-display-reply-deliver'>,
  ws: ControlSocket,
): void {
  const session = context.findSession(message);
  if (!session) {
    context.replyApplied(ws, message, 'session-display-reply-deliver-result', { id: message.id, ok: false, error: 'Session not found' });
    return;
  }
  if (!session.hasTerminal || session.ptyProcess === null) {
    context.replyApplied(ws, message, 'session-display-reply-deliver-result', { id: session.id, ok: false, error: 'Session has no live terminal' });
    return;
  }
  const formatted = formatDisplayReplyDelivery({
    kind: message.kind,
    index: message.index,
    label: message.label,
    note: message.note,
    deliveredSecretValues: session.deliveredSecretValues(),
  });
  const delivery = session.deliverOperatorText(formatted);
  if (!delivery.ok) {
    const error = delivery.reason === 'not-idle' ? 'Session is busy and cannot accept input right now' : 'Session has no live terminal';
    context.replyApplied(ws, message, 'session-display-reply-deliver-result', { id: session.id, ok: false, error });
    return;
  }
  context.replyApplied(ws, message, 'session-display-reply-deliver-result', { id: session.id, ok: true });
}

function deliverTerminalText(
  session: NonNullable<ReturnType<ControlContext['findSession']>>,
  formatted: string,
): { ok: true } | { ok: false; error: string } {
  const delivery = session.deliverOperatorText(formatted);
  if (delivery.ok) return { ok: true };
  return { ok: false, error: delivery.reason === 'not-idle' ? 'Session is busy and cannot accept input right now' : 'Session has no live terminal' };
}

function deliverDisplayAnswer(
  context: ControlContext,
  sessionDisplays: ControlHandlerDeps['sessionDisplays'],
  message: ClientMessageOf<'session-display-answer'>,
  ws: ControlSocket,
): void {
  const session = context.findSession(message);
  if (!sessionDisplays || !session) {
    context.replyApplied(ws, message, 'session-display-answer-result', { id: message.id, ok: false, error: 'Session not found' });
    return;
  }
  if (!session.hasTerminal || session.ptyProcess === null) {
    context.replyApplied(ws, message, 'session-display-answer-result', { id: session.id, ok: false, error: 'Session has no live terminal' });
    return;
  }
  if (message.submission !== undefined) {
    const outcome = sessionDisplays.submitElement(session.id, message.elementId, message.submission, (formatForSecrets) => deliverTerminalText(session, formatForSecrets(session.deliveredSecretValues())));
    context.replyApplied(ws, message, 'session-display-answer-result', outcome.ok ? { id: session.id, ok: true } : { id: session.id, ok: false, error: outcome.error });
    return;
  }
  if (!message.choices) {
    context.replyApplied(ws, message, 'session-display-answer-result', { id: session.id, ok: false, error: 'Provide choices or a submission payload' });
    return;
  }
  const outcome = sessionDisplays.answerChoice(session.id, message.elementId, message.choices, message.note, ({ title, prompt, choices, note }) => {
    const formatted = formatDisplayAnswerDelivery({ title, prompt, choices, note, deliveredSecretValues: session.deliveredSecretValues() });
    return deliverTerminalText(session, formatted);
  });
  context.replyApplied(ws, message, 'session-display-answer-result', outcome.ok ? { id: session.id, ok: true } : { id: session.id, ok: false, error: outcome.error });
}

function checkDisplayItem(
  context: ControlContext,
  sessionDisplays: ControlHandlerDeps['sessionDisplays'],
  message: ClientMessageOf<'session-display-check'>,
  ws: ControlSocket,
): void {
  const session = context.findSession(message);
  if (!sessionDisplays || !session) {
    context.replyApplied(ws, message, 'session-display-check-result', { id: message.id, ok: false, error: 'Session not found' });
    return;
  }
  const { elementId, itemId, label, isChecked } = message;
  context.replyApplied(ws, message, 'session-display-check-result', { id: session.id, ...sessionDisplays.checkItem(session.id, { elementId, itemId, label, isChecked }) });
}

function closeDisplay(
  context: ControlContext,
  sessionDisplays: ControlHandlerDeps['sessionDisplays'],
  message: ClientMessageOf<'session-display-close'>,
  ws: ControlSocket,
): void {
  const session = context.findSession(message);
  if (!sessionDisplays || !session) {
    context.replyApplied(ws, message, 'session-display-close-result', { id: message.id, ok: false, error: 'Session not found' });
    return;
  }
  sessionDisplays.close(session.id, message.shownAt);
  context.replyApplied(ws, message, 'session-display-close-result', { id: session.id, ok: true });
}

const INSPECT_INVALID_REPLIES = {
  'session-doc-read': (msg, requestId, message) => ({ type: 'session-doc-response', requestId, id: typeof msg?.id === 'string' ? msg.id : '', path: typeof msg?.path === 'string' ? msg.path : '', ok: false, error: message }),
  'session-doc-asset-read': (msg, requestId, message) => ({ type: 'session-doc-asset-response', requestId, id: typeof msg?.id === 'string' ? msg.id : '', path: typeof msg?.path === 'string' ? msg.path : '', src: typeof msg?.src === 'string' ? msg.src : '', ok: false, error: message }),
  'session-doc-open': (msg, requestId, message) => ({ type: 'session-doc-open-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', path: typeof msg?.path === 'string' ? msg.path : '', ok: false, error: message }),
  'session-doc-save': (msg, requestId, message) => ({ type: 'session-doc-save-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', path: typeof msg?.path === 'string' ? msg.path : '', ok: false, error: message }),
  'session-display-check': (rawMessage, requestId, message) => ({ type: 'session-display-check-result', requestId, id: typeof rawMessage?.id === 'string' ? rawMessage.id : '', ok: false, error: message }),
  'session-display-close': (msg, requestId, message) => ({ type: 'session-display-close-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
  'session-display-reopen': (msg, requestId, message) => ({ type: 'session-display-reopen-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
  'session-display-pick-deliver': (msg, requestId, message) => ({ type: 'session-display-pick-deliver-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
  'session-display-reply-deliver': (rawMessage, requestId, message) => ({ type: 'session-display-reply-deliver-result', requestId, id: typeof rawMessage?.id === 'string' ? rawMessage.id : '', ok: false, error: message }),
  'session-display-answer': (rawMessage, requestId, message) => ({ type: 'session-display-answer-result', requestId, id: typeof rawMessage?.id === 'string' ? rawMessage.id : '', ok: false, error: message }),
} satisfies InvalidReplyTable;

function createInspectHandlers(context: ControlContext, deps: ControlHandlerDeps): ControlHandlerGroup {
  const { findSession, replyApplied } = context;
  const { readTracePage = null, sessionDocs = null, sessionDisplays = null } = deps;

  const handlers = {
    'debug-state': (msg: ClientMessageOf<'debug-state'>, ws: ControlSocket) => {
      const s = findSession(msg);
      if (!s) { sendError(ws, SESSION_GONE_TEXT); return; }
      ws.send(JSON.stringify({ type: 'debug-state-response', id: s.id, payload: s.getDebugState() }));
    },
    'session-trace': async (message: ClientMessageOf<'session-trace'>, ws: ControlSocket) => {
      const requestedSessionId = message.id;
      const session = findSession(message);
      if (!session) return sendError(ws, 'Session not found', { id: requestedSessionId, requestId: message.requestId });
      if (!readTracePage) return sendError(ws, 'Session trace is not enabled', { id: session.id, requestId: message.requestId });
      const endingAt = message.endingAt === 'tail' || typeof message.endingAt === 'number' ? message.endingAt : undefined;
      try {
        const page = await readTracePage(session.id, { after: message.after ?? 0, ...(endingAt !== undefined ? { endingAt } : {}) });
        ws.send(JSON.stringify({ type: 'session-trace-response', id: session.id, ...(message.requestId ? { requestId: message.requestId } : {}), ...page, records: page.records.filter((record) => record.kind !== 'system_delivery') }));
      } catch (error) {
        sendError(ws, `Session trace read failed: ${errorMessage(error)}`, { id: session.id, requestId: message.requestId });
      }
    },
    'session-doc-read': async (message: ClientMessageOf<'session-doc-read'>, ws: ControlSocket) => {
      const reply = { type: 'session-doc-response', requestId: message.requestId ?? null, id: message.id, path: message.path };
      const session = findSession(message);
      if (!sessionDocs || !session) return ws.send(JSON.stringify({ ...reply, ok: false, error: 'Session not found' }));
      try {
        ws.send(JSON.stringify({ ...reply, ...await sessionDocs.read(session, message.path) }));
      } catch (error) {
        ws.send(JSON.stringify({ ...reply, ok: false, error: `Read failed: ${errorMessage(error)}` }));
      }
    },
    'session-doc-asset-read': async (message: ClientMessageOf<'session-doc-asset-read'>, ws: ControlSocket) => {
      const reply = { type: 'session-doc-asset-response', requestId: message.requestId ?? null, id: message.id, path: message.path, src: message.src };
      const session = findSession(message);
      if (!sessionDocs || !session) return ws.send(JSON.stringify({ ...reply, ok: false, error: 'Session not found' }));
      try {
        ws.send(JSON.stringify({ ...reply, ...await sessionDocs.readImage(session, message.path, message.src) }));
      } catch (error) {
        ws.send(JSON.stringify({ ...reply, ok: false, error: `Read failed: ${errorMessage(error)}` }));
      }
    },
    'session-doc-save': async (message: ClientMessageOf<'session-doc-save'>, ws: ControlSocket) => {
      const basePayload = { id: message.id, path: message.path };
      const session = findSession(message);
      if (!sessionDocs || !session) {
        replyApplied(ws, message, 'session-doc-save-result', { ...basePayload, ok: false, error: 'Session not found' });
        return;
      }
      try {
        replyApplied(ws, message, 'session-doc-save-result', { ...basePayload, ...await sessionDocs.save(session, message.path, message.text, message.baseHash) });
      } catch (error) {
        replyApplied(ws, message, 'session-doc-save-result', { ...basePayload, ok: false, error: `Save failed: ${errorMessage(error)}` });
      }
    },
    'session-doc-open': async (message: ClientMessageOf<'session-doc-open'>, ws: ControlSocket) => {
      const basePayload = { id: message.id, path: message.path };
      const session = findSession(message);
      if (!sessionDocs || !session) {
        replyApplied(ws, message, 'session-doc-open-result', { ...basePayload, ok: false, error: 'Session not found' });
        return;
      }
      try {
        const opened = await sessionDocs.surface(session, { path: message.path });
        replyApplied(ws, message, 'session-doc-open-result', opened.ok ? { ...basePayload, ok: true } : { ...basePayload, ok: false, error: opened.error });
      } catch (error) {
        replyApplied(ws, message, 'session-doc-open-result', { ...basePayload, ok: false, error: `Open failed: ${errorMessage(error)}` });
      }
    },
    'session-display-check': (message: ClientMessageOf<'session-display-check'>, ws: ControlSocket) => checkDisplayItem(context, sessionDisplays, message, ws),
    'session-display-close': (message: ClientMessageOf<'session-display-close'>, ws: ControlSocket) => closeDisplay(context, sessionDisplays, message, ws),
    'session-display-reopen': (message: ClientMessageOf<'session-display-reopen'>, ws: ControlSocket) => {
      const session = findSession(message);
      if (!sessionDisplays || !session) {
        replyApplied(ws, message, 'session-display-reopen-result', { id: message.id, ok: false, error: 'Session not found' });
        return;
      }
      const isReopened = sessionDisplays.reopen(session.id, message.view);
      replyApplied(ws, message, 'session-display-reopen-result', isReopened ? { id: session.id, ok: true } : { id: session.id, ok: false, error: 'This session has no display to show' });
    },
    'session-display-pick-deliver': (message: ClientMessageOf<'session-display-pick-deliver'>, ws: ControlSocket) => deliverPickedElement(context, sessionDisplays, message, ws),
    'session-display-reply-deliver': (message: ClientMessageOf<'session-display-reply-deliver'>, ws: ControlSocket) => deliverDisplayReply(context, message, ws),
    'session-display-answer': (message: ClientMessageOf<'session-display-answer'>, ws: ControlSocket) => deliverDisplayAnswer(context, sessionDisplays, message, ws),
  } satisfies ControlHandlerTable;

  return { handlers, invalidReplies: INSPECT_INVALID_REPLIES, genericErrorTypes: ['debug-state', 'session-trace'] };
}

export { createInspectHandlers };
