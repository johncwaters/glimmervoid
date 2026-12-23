import { flush } from 'solid-js';
import { awaitRemoteFrame } from '../machines/machine-frame-host.ts';
import { inNameOrder } from '../machines/machines-core.ts';
import type { FramePhase } from '../machines/machine-frame-core.ts';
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

export function createMachineChoice({ machineId: initialMachineId, isListOpen, onHandOver }: { machineId: string | null; isListOpen: boolean; onHandOver: (machineId: string) => void }): MachineSlot {
  const choice = createSyncedSignal<MachineChoiceState>({ machines: listedMachines(), pickedMachineId: initialMachineId, pickedPhase: { kind: 'opening' }, isListOpen });
  let awaited: { machineId: string; stop: () => void } | null = null;

  function stopAwaiting(): void {
    awaited?.stop();
    awaited = null;
  }

  function followPhase(machineId: string, pickedPhase: FramePhase): void {
    if (awaited?.machineId !== machineId || pickedPhase === choice.peek().pickedPhase) return;
    if (pickedPhase.kind === 'ready') {
      stopAwaiting();
      onHandOver(machineId);
      return;
    }
    choice.update((current) => ({ ...current, pickedPhase }));
    flush();
  }

  function awaitPickedMachine(): void {
    const picked = choice.peek().isListOpen ? null : pickedMachineOf(choice.peek());
    if (picked?.id === awaited?.machineId) return;
    stopAwaiting();
    if (!picked) return;
    const nextAwaited = { machineId: picked.id, stop: () => {} };
    awaited = nextAwaited;
    nextAwaited.stop = awaitRemoteFrame(picked.id, (phase) => followPhase(picked.id, phase));
    if (awaited !== nextAwaited) nextAwaited.stop();
  }

  function change(changes: Partial<MachineChoiceState>): void {
    choice.update((current) => ({ ...current, ...changes }));
    flush();
    awaitPickedMachine();
  }

  function follow(): () => void {
    const stopMachines = onMachinesApplied((message) => {
      if (MACHINE_LIST_MESSAGES.has(message.type)) change({ machines: listedMachines() });
    });
    let isFollowing = true;
    queueMicrotask(() => { if (isFollowing) awaitPickedMachine(); });
    return () => {
      isFollowing = false;
      stopMachines();
      stopAwaiting();
    };
  }

  return {
    read: () => machineSlotViewOf(choice.read()),
    peek: () => machineSlotViewOf(choice.peek()),
    press: () => change({ isListOpen: true }),
    pick: (machineId) => change({ machines: listedMachines(), pickedMachineId: machineId, pickedPhase: { kind: 'opening' }, isListOpen: false }),
    closeList: () => { if (choice.peek().isListOpen) change({ isListOpen: false }); },
    follow,
  };
}
