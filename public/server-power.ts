import { shouldShowServerAction } from '#shared/client-trust.ts';
import { sendControlMsg } from './control-ws.ts';
import { getSessionCount } from './session-card/lifecycle.ts';
import { openConfirmDialog } from './session-card/modal.ts';
import clientTrustCollection from './state/collections/client-trust.ts';

interface ServerPowerAction {
  title: string;
  confirmLabel: string;
  danger: boolean;
  idleMessage: string;
  actionAfterKillingSessions: string;
  send: () => boolean;
}

function confirmServerPowerAction({ title, confirmLabel, danger, idleMessage, actionAfterKillingSessions, send }: ServerPowerAction) {
  const count = getSessionCount();
  const suffix = count > 1 ? 's' : '';
  const message = count > 0 ? `Kill ${count} session${suffix} and ${actionAfterKillingSessions}?` : idleMessage;
  openConfirmDialog({ title, message, confirmLabel, danger: danger || count > 0, onConfirm: send });
}

function confirmServerRestart() {
  confirmServerPowerAction({ title: 'Restart Server', confirmLabel: 'Restart', danger: false, idleMessage: 'Restart the server?', actionAfterKillingSessions: 'restart the server', send: () => sendControlMsg({ type: 'restart-server' }) });
}

function confirmServerShutdown() {
  confirmServerPowerAction({ title: 'Shut Down Server', confirmLabel: 'Shut Down', danger: true, idleMessage: 'Shut down the server?', actionAfterKillingSessions: 'shut down the server', send: () => sendControlMsg({ type: 'shutdown' }) });
}

function isShutdownShown(): boolean {
  const { trust } = clientTrustCollection.state;
  return trust !== null && shouldShowServerAction('shutdown', trust);
}

export { confirmServerRestart, confirmServerShutdown, isShutdownShown };
