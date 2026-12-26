import { errorMessage } from '../../shared/text.ts';
import { canTakeOver, readHandover, takeOver } from '../session-takeover.ts';
import type { Session } from '../sessions.ts';
import type { TerminalKeeperClient } from './keeper-client.ts';
import type { KeptTerminal } from '../../shared/contracts/terminal-keeper.ts';

function takeOverOne(client: TerminalKeeperClient, { terminalId, handover: recorded }: KeptTerminal, sessionById: ReadonlyMap<string, Session>): boolean {
  try {
    const handover = readHandover(recorded);
    const session = handover === null ? undefined : sessionById.get(handover.sessionId);
    if (handover === null || session === undefined || !canTakeOver(session, handover)) return false;
    takeOver(session, handover, client.takeOver(terminalId), client.doorPort);
    console.log(`[terminal-keeper] ${session.name} kept running through the restart`);
    return true;
  } catch (error) {
    console.warn(`[terminal-keeper] could not take a running agent over: ${errorMessage(error)}`);
    return false;
  }
}

async function takeOverKept(client: TerminalKeeperClient, sessionById: ReadonlyMap<string, Session>, isStopping: () => boolean): Promise<void> {
  for (const kept of client.kept()) {
    if (isStopping()) return;
    const isTakenOver = takeOverOne(client, kept, sessionById);
    if (!isTakenOver) await client.end(kept.terminalId);
  }
}

export { takeOverKept };
