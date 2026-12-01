import { noteBoardSessionTraceChanged } from '../../board-session/board-session-signals.ts';
import '../../doc-editor/doc-editor.ts';
import '../../preview/preview-page.ts';
import '../../session-card/secret-request-face.ts';
import '../../state/collections/secret-approvals.ts';
import { applyTraceChanged, applyTraceResponse } from '../../trace-store.ts';
import type { DashboardHandlerTable } from '../core/message-dispatch-core.ts';

const messageHandlers = {
  'session-trace-response': (msg) => applyTraceResponse(msg),
  'session-trace-changed': (msg) => { applyTraceChanged(msg); noteBoardSessionTraceChanged(msg.id); },
} satisfies DashboardHandlerTable;

export { messageHandlers as faceHandlers };
