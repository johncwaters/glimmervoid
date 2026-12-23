import type { HomeRepository, LinkedMachine, SessionSummary } from '#shared/contracts/machines.ts';
import { defineCollection } from '../define-collection.ts';

export interface LinkedMachineSessions {
  machine: LinkedMachine;
  sessions: SessionSummary[];
}

interface MachinesCollectionState {
  homeRepositories: HomeRepository[];
  linkedById: Record<string, LinkedMachineSessions>;
}

const appliedListeners = new Set<() => void>();

function sessionsAfterChange(previous: readonly SessionSummary[], changed: readonly SessionSummary[], removedIds: readonly string[]): SessionSummary[] {
  const sessionById = new Map(previous.map((session) => [session.id, session]));
  for (const session of changed) sessionById.set(session.id, session);
  for (const sessionId of removedIds) sessionById.delete(sessionId);
  return [...sessionById.values()];
}

const machinesCollection = defineCollection<MachinesCollectionState>({
  name: 'machines',
  key: null,
  initial: { homeRepositories: [], linkedById: {} },
  apply(draft, message) {
    if (message.type === 'snapshot') {
      draft.linkedById = {};
      return;
    }
    if (message.type === 'machines-snapshot') {
      draft.homeRepositories = message.homeRepositories;
      draft.linkedById = Object.fromEntries(message.machines.map((linked) => [linked.machine.id, linked]));
      return;
    }
    if (message.type === 'home-repositories') {
      draft.homeRepositories = message.homeRepositories;
      return;
    }
    if (message.type === 'machine-removed') {
      delete draft.linkedById[message.id];
      return;
    }
    if (message.type !== 'machine-changed') return;
    draft.linkedById[message.machine.id] = {
      machine: message.machine,
      sessions: sessionsAfterChange(draft.linkedById[message.machine.id]?.sessions ?? [], message.changed, message.removedIds),
    };
  },
  onApplied() {
    for (const listener of [...appliedListeners]) listener();
  },
});

export function linkedMachines(): LinkedMachineSessions[] {
  return Object.values(machinesCollection.state.linkedById);
}

export function homeRepositories(): readonly HomeRepository[] {
  return machinesCollection.state.homeRepositories;
}

export function onMachinesApplied(listener: () => void): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default machinesCollection;
