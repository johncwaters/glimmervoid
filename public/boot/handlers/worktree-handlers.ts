import { setChangeMap, setReviewState, noteWorktreeChanged, setSessionDiff, setSessionDiffError } from '../../review/review-store.ts';
import type { DashboardHandlerTable } from '../core/message-dispatch-core.ts';

const messageHandlers = {
  'session-diff':       (msg) => { setSessionDiff(msg.id, msg); },
  'session-diff-error': (msg) => { setSessionDiffError(msg.id, msg.message); },
  'change-map':         (msg) => setChangeMap(msg.id, msg.map),
  'review-state':       (msg) => setReviewState(msg.id, msg.state),
  'session-changed':    (msg) => noteWorktreeChanged(msg.id),
} satisfies DashboardHandlerTable;

export { messageHandlers as worktreeHandlers };
