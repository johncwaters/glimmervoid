import { flush } from 'solid-js';
import { inNameOrder } from '../machines/machines-core.ts';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { machineSlotViewOf, pickedMachineOf } from './machine-slot-core.ts';
import type { MachineChoiceState, MachineSlotView } from './machine-slot-core.ts';

export interface MachineSlot {
  read: () => MachineSlotView;
  peek: () => MachineSlotView;
  press: () => void;
  pick: (machineId: string | null) => void;
  closeList: () => void;
  follow: () => () => void;
}

export interface NamedMachine {
  name: string;
  onPress: () => void;
}

export function createNamedMachineSlot({ name, onPress }: NamedMachine): MachineSlot {
  const view: MachineSlotView = { wordText: name, panel: null, isHomePicked: true };
  return { read: () => view, peek: () => view, press: onPress, pick: () => {}, closeList: () => {}, follow: () => () => {} };
}

const MACHINE_LIST_MESSAGES: ReadonlySet<string> = new Set(['machines-snapshot', 'machine-changed', 'machine-removed']);

function listedMachines() {
  return inNameOrder(linkedMachines()).map(({ machine }) => machine);
}

export function createMachineChoice({ isListOpen, onHandOver }: { isListOpen: boolean; onHandOver: (machineId: string) => void }): MachineSlot {
  const choice = createSyncedSignal<MachineChoiceState>({ machines: listedMachines(), pickedMachineId: null, isListOpen });

  function change(changes: Partial<MachineChoiceState>): void {
    choice.update((current) => ({ ...current, ...changes }));
    flush();
    const picked = pickedMachineOf(choice.peek());
    if (picked?.state === 'connected' && !choice.peek().isListOpen) onHandOver(picked.id);
  }

  return {
    read: () => machineSlotViewOf(choice.read()),
    peek: () => machineSlotViewOf(choice.peek()),
    press: () => change({ isListOpen: true }),
    pick: (machineId) => change({ machines: listedMachines(), pickedMachineId: machineId, isListOpen: false }),
    closeList: () => { if (choice.peek().isListOpen) change({ isListOpen: false }); },
    follow: () => onMachinesApplied((message) => {
      if (MACHINE_LIST_MESSAGES.has(message.type)) change({ machines: listedMachines() });
    }),
  };
}
