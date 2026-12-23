import os from 'node:os';

import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { LinkedMachine, MachineView } from '../../shared/contracts/machines.ts';
import { linkedMachineStateOf } from './core/machine-link-core.ts';
import { createSentRows } from './core/session-summary-core.ts';
import type { MachineRegistry } from './machine-registry.ts';

type MachinesSnapshot = UnsentServerMessageOf<'machines-snapshot'>;
type MachineFrame = UnsentServerMessageOf<'machine-changed'> | UnsentServerMessageOf<'machine-removed'>;

interface SentMachine {
  headerText: string;
  sessionIds: readonly string[];
  rows: ReturnType<typeof createSentRows>;
}

function linkedMachineOf(view: MachineView): LinkedMachine {
  return { id: view.entry.id, name: view.entry.name, state: linkedMachineStateOf(view), reason: view.reason };
}

function createMachineBroadcast({ registry, broadcast }: { registry: Pick<MachineRegistry, 'events' | 'list'>; broadcast: (frame: MachineFrame) => void }) {
  const sentByMachineId = new Map<string, SentMachine>();

  registry.events.on('change', (view) => {
    const machine = linkedMachineOf(view);
    const headerText = JSON.stringify(machine);
    const sent = sentByMachineId.get(machine.id) ?? { headerText: '', sessionIds: [], rows: createSentRows() };
    const sessionIds = view.sessions.map((session) => session.id);
    for (const sessionId of new Set([...sent.sessionIds, ...sessionIds])) sent.rows.noteChanged(sessionId);
    const { changed, removedIds } = sent.rows.takeChanged(view.sessions);
    sentByMachineId.set(machine.id, { headerText, sessionIds, rows: sent.rows });
    if (headerText === sent.headerText && changed.length === 0 && removedIds.length === 0) return;
    broadcast({ type: 'machine-changed', homeName: os.hostname(), machine, changed, removedIds });
  });

  registry.events.on('removed', (machineId) => {
    sentByMachineId.delete(machineId);
    broadcast({ type: 'machine-removed', id: machineId });
  });

  return {
    snapshotMessage: (): MachinesSnapshot | null => {
      const views = registry.list();
      if (views.length === 0) return null;
      return { type: 'machines-snapshot', homeName: os.hostname(), machines: views.map((view) => ({ machine: linkedMachineOf(view), sessions: view.sessions })) };
    },
  };
}

export { createMachineBroadcast };
export type { MachineFrame, MachinesSnapshot };
