import { clock } from '../../shared/clock.ts';
import { MACHINE_VAULT_ANSWER_ROUTE } from '../../shared/contracts/machines.ts';
import type { ReceivedVaultFrame, VaultAsk, VaultReply } from '../../shared/contracts/machines.ts';
import type { ChildMachines } from './child-machines.ts';

const REPLY_TIMEOUT_MS = 10_000;
const ANSWERED_ASK_KEPT_MS = 60_000;
const OPEN_ASKS_PER_MACHINE = 64;

type HeldAsk = { machineId: string } & (
  | { phase: 'answering'; reply: Promise<VaultReply> }
  | { phase: 'undelivered'; reply: Promise<VaultReply>; answeredAtMs: number }
  | { phase: 'delivered'; answeredAtMs: number }
);

function refused(error: string): VaultReply {
  return { kind: 'refused', error };
}

function createLinkedAsks({ machines, replyTo }: { machines: Pick<ChildMachines, 'ask'>; replyTo: (machineId: string, ask: VaultAsk | null) => Promise<VaultReply> }) {
  const heldAskById = new Map<string, HeldAsk>();

  function dropOldAnswers(): void {
    const keptSinceMs = clock.nowMs() - ANSWERED_ASK_KEPT_MS;
    for (const [key, held] of heldAskById) if (held.phase !== 'answering' && held.answeredAtMs < keptSinceMs) heldAskById.delete(key);
  }

  function hasRoomFor(machineId: string): boolean {
    const openAsks = [...heldAskById.values()].filter((held) => held.machineId === machineId && held.phase !== 'delivered');
    return openAsks.length < OPEN_ASKS_PER_MACHINE;
  }

  async function deliver(machineId: string, askId: string, reply: VaultReply): Promise<boolean> {
    const answer = await machines.ask(machineId, MACHINE_VAULT_ANSWER_ROUTE, { askId, reply }, REPLY_TIMEOUT_MS);
    if (answer.kind === 'unanswered') return false;
    if (answer.reply.ok || reply.kind === 'refused') return true;
    const refusal = refused(`this machine did not take the answer: ${answer.reply.error}`);
    return (await machines.ask(machineId, MACHINE_VAULT_ANSWER_ROUTE, { askId, reply: refusal }, REPLY_TIMEOUT_MS)).kind === 'answered';
  }

  return async function takeAsk(machineId: string, { askId, ask }: ReceivedVaultFrame): Promise<void> {
    dropOldAnswers();
    const key = `${machineId} ${askId}`;
    const known = heldAskById.get(key);
    if (known !== undefined && known.phase !== 'undelivered') return;
    if (known === undefined && !hasRoomFor(machineId)) {
      await deliver(machineId, askId, refused('the main machine already holds as many requests of this machine as it takes'));
      return;
    }
    const reply = known?.reply ?? replyTo(machineId, ask);
    heldAskById.set(key, { machineId, phase: 'answering', reply });
    const isDelivered = await deliver(machineId, askId, await reply);
    const answeredAtMs = clock.nowMs();
    heldAskById.set(key, isDelivered ? { machineId, phase: 'delivered', answeredAtMs } : { machineId, phase: 'undelivered', reply, answeredAtMs });
  };
}

export { createLinkedAsks, refused };
