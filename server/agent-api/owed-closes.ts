import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import type { ChildAnswer } from '../machines/child-machines.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

interface OwedClosesOptions {
  isConnected: (machineId: string) => boolean;
  askToClose: (machineId: string, childId: string) => Promise<ChildAnswer>;
  logger: AgentApiRuntime['logger'];
}

function createOwedCloses({ isConnected, askToClose, logger }: OwedClosesOptions) {
  const owedClosesByMachineId = new Map<string, Set<string>>();
  const payingMachineIds = new Set<string>();

  function owe(machineId: string, childId: string): void {
    const owedChildIds = owedClosesByMachineId.get(machineId) ?? new Set<string>();
    owedClosesByMachineId.set(machineId, owedChildIds);
    if (owedChildIds.size < CHILD_MESSAGE_LIMITS.listedChildren) owedChildIds.add(childId);
    pay(machineId);
  }

  function pay(machineId: string): void {
    const owedChildIds = owedClosesByMachineId.get(machineId);
    if (owedChildIds === undefined || payingMachineIds.has(machineId)) return;
    payingMachineIds.add(machineId);
    closeOneByOne(machineId, owedChildIds)
      .catch((error: unknown) => logger.warn(`[placed-children] could not close sessions on ${machineId}: ${errorMessage(error)}`))
      .finally(() => payingMachineIds.delete(machineId));
  }

  async function closeOneByOne(machineId: string, owedChildIds: Set<string>): Promise<void> {
    for (const childId of owedChildIds) {
      if (!isConnected(machineId)) return;
      const answer = await askToClose(machineId, childId);
      if (answer.kind === 'unanswered') return;
      owedChildIds.delete(childId);
    }
  }

  return { owe, pay, forget: (machineId: string) => { owedClosesByMachineId.delete(machineId); } };
}

export { createOwedCloses };
