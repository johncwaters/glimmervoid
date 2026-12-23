import os from 'node:os';

import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { LinkedMachine, MachineView } from '../../shared/contracts/machines.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import { linkedMachineStateOf } from './core/machine-link-core.ts';
import { createSentRows } from './core/session-summary-core.ts';
import type { MachineRegistry } from './machine-registry.ts';

type MachinesSnapshot = UnsentServerMessageOf<'machines-snapshot'>;
type MachineFrame = UnsentServerMessageOf<'machine-changed'> | UnsentServerMessageOf<'machine-removed'>;

const RELAY_GAP_MS = 1000;

function linkedMachineOf(view: MachineView): LinkedMachine {
  return { id: view.entry.id, name: view.entry.name, state: linkedMachineStateOf(view), reason: view.reason, isPartial: view.isPartial };
}

function createMachineRelay(broadcast: (frame: MachineFrame) => void) {
  const sentRows = createSentRows();
  let sentHeaderText = '';
  let sentSessionIds: readonly string[] = [];
  let relayedView: MachineView | null = null;
  let waitingView: MachineView | null = null;
  let gapTimer: NodeJS.Timeout | null = null;

  function frameOf(view: MachineView): MachineFrame | null {
    const machine = linkedMachineOf(view);
    const headerText = JSON.stringify(machine);
    const sessionIds = view.sessions.map((session) => session.id);
    for (const sessionId of new Set([...sentSessionIds, ...sessionIds])) sentRows.noteChanged(sessionId);
    const { changed, removedIds } = sentRows.takeChanged(view.sessions);
    const isUnchanged = headerText === sentHeaderText && changed.length === 0 && removedIds.length === 0;
    sentHeaderText = headerText;
    sentSessionIds = sessionIds;
    return isUnchanged ? null : { type: 'machine-changed', homeName: os.hostname(), machine, changed, removedIds };
  }

  function relay(view: MachineView): void {
    waitingView = view;
    if (gapTimer !== null) return;
    const frame = frameOf(view);
    relayedView = view;
    waitingView = null;
    if (frame === null) return;
    broadcast(frame);
    gapTimer = unrefTimer(setTimeout(() => {
      gapTimer = null;
      if (waitingView !== null) relay(waitingView);
    }, RELAY_GAP_MS));
  }

  return {
    relay,
    relayedView: () => relayedView,
    stop: (): void => {
      waitingView = null;
      if (gapTimer !== null) clearTimeout(gapTimer);
    },
  };
}

function createMachineBroadcast({ registry, broadcast }: { registry: Pick<MachineRegistry, 'events' | 'list'>; broadcast: (frame: MachineFrame) => void }) {
  const relayByMachineId = new Map<string, ReturnType<typeof createMachineRelay>>();

  registry.events.on('change', (view) => {
    const machineRelay = relayByMachineId.get(view.entry.id) ?? createMachineRelay(broadcast);
    relayByMachineId.set(view.entry.id, machineRelay);
    machineRelay.relay(view);
  });

  registry.events.on('removed', (machineId) => {
    relayByMachineId.get(machineId)?.stop();
    relayByMachineId.delete(machineId);
    broadcast({ type: 'machine-removed', id: machineId });
  });

  return {
    snapshotMessage: (): MachinesSnapshot | null => {
      const views = registry.list().map((view) => relayByMachineId.get(view.entry.id)?.relayedView() ?? view);
      if (views.length === 0) return null;
      return { type: 'machines-snapshot', homeName: os.hostname(), machines: views.map((view) => ({ machine: linkedMachineOf(view), sessions: view.sessions })) };
    },
    stop: (): void => { for (const machineRelay of relayByMachineId.values()) machineRelay.stop(); },
  };
}

export { createMachineBroadcast };
export type { MachineFrame, MachinesSnapshot };
