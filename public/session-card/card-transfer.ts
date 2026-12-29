import type { ModelSelection } from '#shared/contracts/agent-models.ts';
import { errorMessage } from '#shared/text.ts';
import { serverOfSession } from '../control-ws.ts';
import { holdMachine, openMachineSession } from '../machines/machine-sessions.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { revealAddedSession } from '../session-actions.ts';
import importSessionTransferAction, { exportSessionTransfer } from '../state/actions/import-session-transfer.ts';
import removeSessionAction from '../state/actions/remove-session.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { supportsSessionTransfer } from './switch-model-core.ts';

interface TransferSessionInput {
  sessionId: string;
  targetServer: ServerKey;
  setup: ModelSelection;
  label?: string;
}

function serverTransferRefusal(server: ServerKey): string | null {
  if (server === HOME_SERVER) return null;
  const entry = linkedMachines().find(({ machine }) => machine.id === server);
  if (entry !== undefined && supportsSessionTransfer(entry.machine)) return null;
  return `${entry?.machine.name ?? 'That machine'} needs to be connected on a newer Glimmervoid version to move sessions.`;
}

function revealMovedSession(targetServer: ServerKey, sessionId: string): null {
  if (targetServer === HOME_SERVER) {
    revealAddedSession(sessionId);
    return null;
  }
  openMachineSession({ machineId: targetServer, sessionId });
  return null;
}

export async function transferSessionToDevice({ sessionId, targetServer, setup, label }: TransferSessionInput): Promise<string | null> {
  const refusal = serverTransferRefusal(serverOfSession(sessionId)) ?? serverTransferRefusal(targetServer);
  if (refusal !== null) return refusal;
  const releaseTarget = targetServer === HOME_SERVER ? () => {} : holdMachine(targetServer);
  try {
    const exported = await exportSessionTransfer(sessionId);
    if (exported.type !== 'export-session-transfer-result') return 'Unexpected reply while preparing session transfer.';
    if (!exported.ok || !exported.transfer) return exported.error ?? 'Could not prepare this session for transfer.';

    const imported = await importSessionTransferAction({ transfer: exported.transfer, setup, server: targetServer });
    if (!imported.ok) {
      const refused = imported.refusedReply;
      if (refused?.type === 'import-session-transfer-result' && refused.error) return refused.error;
      return `Could not start the session on the target device: ${imported.error.message}`;
    }
    if (imported.reply.type !== 'import-session-transfer-result' || !imported.reply.sessionId) {
      return 'Unexpected reply while starting the session on the target device.';
    }

    await removeSessionAction({ id: sessionId, discardWork: true, label });
    return revealMovedSession(targetServer, imported.reply.sessionId);
  } catch (error) {
    return `The session was not moved: ${errorMessage(error)}`;
  } finally {
    releaseTarget();
  }
}
