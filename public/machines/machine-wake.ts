import { onMachinesApplied } from '../state/collections/machines.ts';
import { requestMachineWake } from '../state/wake-machine-request.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { WakeAsk } from './machines-core.ts';

const wakeAskById = createSyncedSignal<Readonly<Record<string, WakeAsk>>>({});
const runningWakeById = new Map<string, Promise<string | null>>();

function noteAsk(machineId: string, ask: WakeAsk | null): void {
  wakeAskById.update(({ [machineId]: _earlierAsk, ...others }) => (ask === null ? others : { ...others, [machineId]: ask }));
}

export function wakeMachine(machineId: string): Promise<string | null> {
  const runningWake = runningWakeById.get(machineId);
  if (runningWake) return runningWake;
  noteAsk(machineId, { problem: null });
  const wake = requestMachineWake(machineId).then((problem) => {
    runningWakeById.delete(machineId);
    noteAsk(machineId, problem === null ? null : { problem });
    return problem;
  });
  runningWakeById.set(machineId, wake);
  return wake;
}

export function wakeAskOf(machineId: string): WakeAsk | null {
  return wakeAskById.read()[machineId] ?? null;
}

onMachinesApplied((message) => {
  if (message.type !== 'machine-changed' || message.machine.state !== 'connected' || runningWakeById.has(message.machine.id)) return;
  if (message.machine.id in wakeAskById.peek()) noteAsk(message.machine.id, null);
});
