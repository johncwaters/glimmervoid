import type { SessionReplyRequest } from '../../shared/contracts/machines.ts';
import { remoteRowIdOf, remoteRowOf } from '../../shared/session-link.ts';
import { outcomeTextOf } from '../core/session-reply-core.ts';
import { withoutSessionTags } from '../core/telegram-inbound-core.ts';
import type { RoutableSession } from '../core/telegram-inbound-core.ts';
import { createKeyedSerialQueue, isQueueAdmissionTimeout } from '../spawn-gate.ts';
import { alertedNameOf } from './core/machine-alert-core.ts';
import { shownOutcomeOf } from './core/reply-crossing-core.ts';
import type { MachineWiring } from './machine-wiring.ts';

const REPLY_DEADLINE_MS = 15_000;

interface LinkedSessions {
  list(): RoutableSession[];
  awayMachineNames(): string[];
  heldAskIdOf(rowId: string): string | null;
  reply(session: RoutableSession, reply: SessionReplyRequest): Promise<string>;
}

function createLinkedSessions({ childMachines, snapshotMessage }: Pick<MachineWiring, 'childMachines' | 'snapshotMessage'>): LinkedSessions {
  const machines = () => snapshotMessage()?.machines ?? [];
  const repliesBySession = createKeyedSerialQueue();

  const machineOf = (machineId: string) => machines().find(({ machine }) => machine.id === machineId)?.machine;

  function refusalOf(name: string, machineId: string): string | null {
    const machine = machineOf(machineId);
    if (machine === undefined) return `The machine of ${name} is no longer linked, so nothing was sent.`;
    if (machine.state === 'needs-update') return `Nothing was sent to ${name}: ${machine.name} and this machine run Glimmervoid versions that do not match, so the older one needs an update.`;
    if (machine.state !== 'connected') return `Nothing was sent to ${name}: ${machine.name} is away (${machine.state}). Reply again once it is connected.`;
    return null;
  }

  async function replyOnMachine(session: RoutableSession, machineId: string, sessionId: string, reply: SessionReplyRequest): Promise<string> {
    const name = withoutSessionTags(session.name);
    const deadlineAtMs = performance.now() + REPLY_DEADLINE_MS;
    const ask = async (): Promise<string> => {
      const refusal = refusalOf(name, machineId);
      if (refusal !== null) return refusal;
      const answer = await childMachines.replyToSession(machineId, sessionId, reply, Math.max(1, Math.ceil(deadlineAtMs - performance.now())));
      if (answer.kind === 'unanswered') return `${machineOf(machineId)?.name ?? 'Its machine'} did not answer, so the reply may not have reached ${name}.`;
      return outcomeTextOf(session, shownOutcomeOf(answer.reply));
    };
    return refusalOf(name, machineId) ?? repliesBySession.run(session.id, ask, { admissionTimeoutMs: REPLY_DEADLINE_MS }).catch((error: unknown) => {
      if (!isQueueAdmissionTimeout(error)) throw error;
      return `${name} is still taking an earlier reply, so this one was not sent. Reply again.`;
    });
  }

  return {
    list: () => machines().flatMap(({ machine, sessions }) => sessions.map(({ id, name }) => ({ id: remoteRowIdOf(machine.id, id), name: alertedNameOf(machine.name, name) }))),
    awayMachineNames: () => machines().filter(({ machine }) => machine.state !== 'connected').map(({ machine }) => machine.name),
    heldAskIdOf: (rowId) => {
      const remote = remoteRowOf(rowId);
      return machines().find(({ machine }) => machine.id === remote?.machineId)?.sessions.find(({ id }) => id === remote?.sessionId)?.heldAskId ?? null;
    },
    reply: async (session, reply) => {
      const remote = remoteRowOf(session.id);
      if (remote === null) throw new Error(`${session.id} is not a session of a linked machine`);
      return replyOnMachine(session, remote.machineId, remote.sessionId, reply);
    },
  };
}

export { createLinkedSessions };
export type { LinkedSessions };
