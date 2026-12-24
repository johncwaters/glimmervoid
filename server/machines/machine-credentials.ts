import { z } from 'zod';

import { MACHINE_LINKS_FILENAME } from '../core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from './config-owned-store.ts';

const MachineCredential = z.strictObject({ deviceCookie: z.string().min(1) });

type StoredCredential = { ok: true; deviceCookie: string | null } | { ok: false; problem: string };

interface MachineCredentials {
  read(machineId: string): Promise<StoredCredential>;
  save(machineId: string, deviceCookie: string): boolean;
  forget(machineId: string): boolean;
  forgetAllExcept(machineIds: readonly string[]): boolean;
}

function createMachineCredentials({ configPath }: { configPath: string }): MachineCredentials {
  const store = createConfigOwnedStore({ configPath, stateName: MACHINE_LINKS_FILENAME, recordSchema: MachineCredential });
  const unreadableProblem = `has a pairing that ${store.filePath} no longer shows, because that file cannot be read. Repair it, or move it away and add each machine again.`;

  return {
    read: async (machineId) => {
      const credentialByKey = await store.read();
      if (credentialByKey === null) return { ok: false, problem: unreadableProblem };
      return { ok: true, deviceCookie: store.recordOf(credentialByKey, machineId)?.deviceCookie ?? null };
    },
    save: (machineId, deviceCookie) => store.save(machineId, { deviceCookie }),
    forget: store.forget,
    forgetAllExcept: store.forgetAllExcept,
  };
}

export { createMachineCredentials };
export type { MachineCredentials, StoredCredential };
