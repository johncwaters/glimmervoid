import { reportHeaderError } from '../../action-status.ts';
import '../../state/collections/agent-accounts.ts';
import '../../state/collections/client-trust.ts';
import { applyHooksReport, applyLateHookResult } from '../../state/collections/hooks.ts';
import '../../state/collections/machines.ts';
import '../../state/collections/repository-clones.ts';
import { applyAgentsListedBroadcast } from '../../dialogs.ts';
import { reportSessionProblem } from '../../session-card/card-problems.ts';
import { applySettingsUpdateError } from '../../settings/settings-panel-bridge.ts';
import { applyTraceError } from '../../trace-store.ts';
import { showPostTurnLeftoversBanner, showStarNotice } from '../Banners.tsx';
import { SERVER_ERROR_SOURCE, showServerGoingDown } from '../connection-screen.ts';
import type { DashboardHandlerTable } from '../core/message-dispatch-core.ts';

const messageHandlers = {
  'hooks-report':       (msg) => applyHooksReport(msg),
  'save-hook-result':   () => applyLateHookResult(),
  'delete-hook-result': () => applyLateHookResult(),

  'agents-listed':      (msg) => applyAgentsListedBroadcast(msg),

  'post-turn-leftovers': (msg) => showPostTurnLeftoversBanner(msg),
  'star-hint':          () => showStarNotice(),
  'error':              (msg) => {
    const isUpdateErrorShownInline = applySettingsUpdateError(msg);
    const isTraceErrorShownInline = applyTraceError(msg);
    if (isUpdateErrorShownInline || isTraceErrorShownInline) return;
    if (msg.id) { reportSessionProblem(msg.id, msg.message); return; }
    reportHeaderError({ source: SERVER_ERROR_SOURCE, message: msg.message });
  },
  'shutting-down':      () => showServerGoingDown('Shutting down...', 'Shutting down sessions...'),
  'restarting':         () => showServerGoingDown('Restarting...', 'Restarting server...'),
} satisfies DashboardHandlerTable;

export { messageHandlers as serverHandlers };
