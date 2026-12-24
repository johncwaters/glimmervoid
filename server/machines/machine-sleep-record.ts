import { MachineSleep } from '../../shared/contracts/machines.ts';
import { MACHINE_SLEEP_FILENAME } from '../core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from './config-owned-store.ts';

interface MachineSleepRecord {
  isAsleep(machineId: string): boolean;
  dueWakeAtOf(machineId: string): number | null;
  noteAsleep(machineId: string, dueWakeAt: number | null): boolean;
  forget(machineId: string): void;
}

function createMachineSleepRecord({ configPath, machineIds }: { configPath: string; machineIds: readonly string[] }): MachineSleepRecord {
  const store = createConfigOwnedStore({ configPath, stateName: MACHINE_SLEEP_FILENAME, recordSchema: MachineSleep });
  const sleepByMachineId = new Map<string, MachineSleep>();
  const storedSleeps = store.readSync();
  if (storedSleeps === null) console.warn(`[machines] ${store.filePath} cannot be read, so no machine is put to sleep or woken for a scheduled session. Repair it or move it away, then restart Glimmervoid.`);
  for (const machineId of machineIds) {
    const sleep = store.recordOf(storedSleeps ?? {}, machineId);
    if (sleep !== null) sleepByMachineId.set(machineId, sleep);
  }
  if (storedSleeps !== null && !store.forgetAllExcept(machineIds)) console.warn('[machines] sleep records of machines no longer in config.json could not be deleted at this start');

  return {
    isAsleep: (machineId) => sleepByMachineId.has(machineId),
    dueWakeAtOf: (machineId) => sleepByMachineId.get(machineId)?.dueWakeAt ?? null,
    noteAsleep: (machineId, dueWakeAt) => {
      if (sleepByMachineId.get(machineId)?.dueWakeAt === dueWakeAt) return true;
      if (!store.save(machineId, { dueWakeAt })) return false;
      sleepByMachineId.set(machineId, { dueWakeAt });
      return true;
    },
    forget: (machineId) => {
      if (sleepByMachineId.delete(machineId) && !store.forget(machineId)) console.warn(`[machines] the sleep record of ${machineId} could not be deleted`);
    },
  };
}

export { createMachineSleepRecord };
export type { MachineSleepRecord };
