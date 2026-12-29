import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { errorMessage } from '../../../shared/text.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import { createChangesWatch } from '../../changes-watch.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { firstGitErrorLine } from '../../core/branch-sync-core.ts';
import { boundPatchForWire, serializedBytesOf } from '../../../session/core/patch-wire-bound-core.ts';
import { DEFAULT_HARD_CEILING } from '../../core/control-send-core.ts';
import type { ControlContext } from '../control-context.ts';
import { SESSION_GONE_TEXT } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';

const SESSION_DIFF_FRAME_BUDGET_BYTES = DEFAULT_HARD_CEILING / 2;

function runSessionReviewForMessage(
  message: ClientMessageOf<'run-session-review'>,
  ws: ControlSocket,
  context: ControlContext,
  deps: ControlHandlerDeps,
): void {
  const session = context.findSession(message);
  if (!session) {
    context.replyApplied(ws, message, 'session-action-result', { id: message.id, ok: false, error: SESSION_GONE_TEXT });
    return;
  }
  if (!deps.sessionReview) {
    context.replyApplied(ws, message, 'session-action-result', { id: session.id, ok: false, error: 'Session review is not available on this server.' });
    return;
  }
  const override = message.agent ? { agent: message.agent } : undefined;
  const conflict = deps.sessionReview.conflictError?.(session.id, override) ?? null;
  if (conflict !== null) {
    context.replyApplied(ws, message, 'session-action-result', { id: session.id, ok: false, error: conflict });
    return;
  }
  void deps.sessionReview.run(session, override);
  context.replyApplied(ws, message, 'session-action-result', { id: session.id, ok: true, error: null });
}

function sendSessionReviewForMessage(
  message: ClientMessageOf<'send-session-review'>,
  ws: ControlSocket,
  context: ControlContext,
  deps: ControlHandlerDeps,
): void {
  const session = context.findSession(message);
  if (!session) {
    context.replyApplied(ws, message, 'session-action-result', { id: message.id, ok: false, error: SESSION_GONE_TEXT });
    return;
  }
  const sent = deps.sessionReview ? deps.sessionReview.deliverFindings(session, message.startedAt) : { ok: false as const, error: 'Session review is not available on this server.' };
  context.replyApplied(ws, message, 'session-action-result', { id: session.id, ok: sent.ok, error: sent.ok ? null : sent.error });
}

function createWorktreeHandlers(context: ControlContext, deps: ControlHandlerDeps): ControlHandlerGroup {
  const { sessions, agentSessions, findSession } = context;

  const changesWatch = createChangesWatch<ControlSocket>({
    findSession: (id) => sessions.get(id) ?? agentSessions.get(id) ?? null,
  });

  const handlers = {
    'request-session-diff': async (msg: ClientMessageOf<'request-session-diff'>, ws: ControlSocket) => {
      const s = findSession(msg);
      if (!s) return;

      try {
        const diff = await s.getDiff();
        const frameBytesBesidesPatch = serializedBytesOf({ ...diff, patch: '', type: 'session-diff', id: s.id });
        const { patch, omittedPaths } = boundPatchForWire(diff.patch, SESSION_DIFF_FRAME_BUDGET_BYTES - frameBytesBesidesPatch);
        ws.send(JSON.stringify({ ...diff, patch, omittedPaths, type: 'session-diff', id: s.id }));
      } catch (error) {
        console.warn(`[control] request-session-diff failed: id=${s.id}: ${errorMessage(error)}`);
        ws.send(JSON.stringify({ type: 'session-diff-error', id: s.id, message: firstGitErrorLine(error) }));
      }
    },
    'request-diff-file': async (msg: ClientMessageOf<'request-diff-file'>, ws: ControlSocket) => {
      const reply = { type: 'diff-file', requestId: msg.requestId ?? null, id: msg.id, path: msg.path };
      const s = findSession(msg);
      if (!s) return ws.send(JSON.stringify({ ...reply, ok: false, oldContents: null, newContents: null, error: 'Session not found' }));
      try {
        const contents = await s.getDiffFileContents({ path: msg.path, oldBlobId: msg.oldBlobId, newBlobId: msg.newBlobId });
        if (!contents.ok) return ws.send(JSON.stringify({ ...reply, ok: false, oldContents: null, newContents: null, error: contents.error }));
        ws.send(JSON.stringify({ ...reply, ...contents }));
      } catch (error) {
        ws.send(JSON.stringify({ ...reply, ok: false, oldContents: null, newContents: null, error: firstGitErrorLine(error) }));
      }
    },
    'watch-session-changes': (msg: ClientMessageOf<'watch-session-changes'>, ws: ControlSocket) => changesWatch.request(ws, msg.id),
    'request-verification': async (msg: ClientMessageOf<'request-verification'>, ws: ControlSocket) => {
      const s = findSession(msg);
      if (!s) return;
      const run = await deps.verification?.shownRun(s.id) ?? null;
      ws.send(JSON.stringify({ type: 'verification-run', id: s.id, run }));
    },
    'request-session-review': (msg: ClientMessageOf<'request-session-review'>, ws: ControlSocket) => {
      const s = findSession(msg);
      if (!s) return;
      ws.send(JSON.stringify({ type: 'session-review', id: s.id, result: deps.sessionReview?.latest(s.id) ?? null }));
      ws.send(JSON.stringify({ type: 'session-review-handback', id: s.id, handback: deps.sessionReview?.latestHandback(s.id) ?? null }));
    },
    'run-session-review': (message: ClientMessageOf<'run-session-review'>, ws: ControlSocket) => runSessionReviewForMessage(message, ws, context, deps),
    'send-session-review': (message: ClientMessageOf<'send-session-review'>, ws: ControlSocket) => sendSessionReviewForMessage(message, ws, context, deps),
  } satisfies ControlHandlerTable;

  const invalidReplies = {
    'request-diff-file': (msg, requestId, message) => ({ type: 'diff-file', requestId, id: typeof msg?.id === 'string' ? msg.id : '', path: typeof msg?.path === 'string' ? msg.path : '', ok: false, oldContents: null, newContents: null, error: message }),
    'run-session-review': (msg, requestId, message) => ({ type: 'session-action-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
    'send-session-review': (clientMessage, requestId, message) => ({ type: 'session-action-result', requestId, id: typeof clientMessage?.id === 'string' ? clientMessage.id : '', ok: false, error: message }),
  } satisfies InvalidReplyTable;

  return { handlers, invalidReplies, genericErrorTypes: ['request-session-diff'] };
}

export { createWorktreeHandlers };
