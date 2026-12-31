import { flush } from 'solid-js';
import { inNameOrder } from '../machines/machines-core.ts';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { machineSlotViewOf } from './machine-slot-core.ts';
import type { MachineChoiceState, MachineSlotView } from './machine-slot-core.ts';

export interface MachineSlot {
  read: () => MachineSlotView;
  peek: () => MachineSlotView;
  press: () => void;
  pick: (machineId: string | null) => void;
  closeList: () => void;
  follow: () => () => void;
}

const MACHINE_LIST_MESSAGES: ReadonlySet<string> = new Set(['machines-snapshot', 'machine-changed', 'machine-removed']);

function listedMachines() {
  return inNameOrder(linkedMachines().filter(({ machine }) => machine.canOpenFrame !== false)).map(({ machine }) => machine);
}

export function createMachineSlot(): MachineSlot {
  const choice = createSyncedSignal<MachineChoiceState>({ machines: listedMachines(), pickedMachineId: null, isListOpen: false });

  function change(changes: Partial<MachineChoiceState>): void {
    choice.update((current) => ({ ...current, ...changes }));
    flush();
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
