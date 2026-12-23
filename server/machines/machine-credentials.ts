import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { errorLabel } from '../../shared/text.ts';
import { MACHINE_LINKS_FILENAME } from '../core/glimmervoid-state-core.ts';
import { takeFileWriteLock } from '../file-write-lock.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { loadJsonStateFile, loadJsonStateFileSync, writeJsonAtomicSync } from '../json-file.ts';

const LOCK_MAX_ATTEMPTS = 10;
const HOME_CONFIG_FILENAME = 'config.json';
const MachineLinksFile = z.record(z.string(), z.strictObject({ deviceCookie: z.string().min(1) }));
type MachineLinksFile = z.infer<typeof MachineLinksFile>;

type StoredCredential = { ok: true; deviceCookie: string | null } | { ok: false; problem: string };

interface MachineCredentials {
  read(machineId: string): Promise<StoredCredential>;
  save(machineId: string, deviceCookie: string): boolean;
  forget(machineId: string): boolean;
  forgetAllExcept(machineIds: readonly string[]): boolean;
}

function createMachineCredentials({ configPath }: { configPath: string }): MachineCredentials {
  const configFilename = path.basename(configPath);
  const ownKeyPrefix = configFilename === HOME_CONFIG_FILENAME ? '' : `${configFilename}/`;
  const keyOf = (machineId: string): string => `${ownKeyPrefix}${machineId}`;
  const isOwnKey = (key: string): boolean => key.slice(0, key.lastIndexOf('/') + 1) === ownKeyPrefix;
  const filePath = glimmervoidStatePath(MACHINE_LINKS_FILENAME);

  const loadPolicy = { filePath, parse: (raw: unknown) => MachineLinksFile.safeParse(raw).data ?? null, quarantine: false, includeNotDir: false };
  const unreadableProblem = `has a pairing that ${filePath} no longer shows, because that file cannot be read. Repair it, or move it away and add each machine again.`;

  function linksFrom(outcome: Awaited<ReturnType<typeof loadJsonStateFile<MachineLinksFile>>>): MachineLinksFile | null {
    if (outcome.status === 'missing') return {};
    return outcome.status === 'loaded' ? outcome.value : null;
  }

  function replaceLinks(changedLinks: (links: MachineLinksFile) => MachineLinksFile): boolean {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const lock = takeFileWriteLock(filePath, { attempts: LOCK_MAX_ATTEMPTS, label: 'machines', warn: console.warn });
    if (lock === null) return false;
    try {
      const links = linksFrom(loadJsonStateFileSync(loadPolicy));
      if (links === null) return false;
      writeJsonAtomicSync(filePath, changedLinks(links), { mode: 0o600 });
      return true;
    } catch (error) {
      console.warn(`[machines] ${filePath} was not written: ${errorLabel(error)}`);
      return false;
    } finally {
      lock.release();
    }
  }

  return {
    read: async (machineId) => {
      const links = linksFrom(await loadJsonStateFile(loadPolicy));
      if (links === null) return { ok: false, problem: unreadableProblem };
      return { ok: true, deviceCookie: Object.hasOwn(links, keyOf(machineId)) ? links[keyOf(machineId)].deviceCookie : null };
    },
    save: (machineId, deviceCookie) => replaceLinks((links) => ({ ...links, [keyOf(machineId)]: { deviceCookie } })),
    forgetAllExcept: (machineIds) => {
      const keptKeys = new Set(machineIds.map(keyOf));
      const isOrphan = (key: string): boolean => isOwnKey(key) && !keptKeys.has(key);
      const links = linksFrom(loadJsonStateFileSync(loadPolicy));
      if (links === null) return false;
      if (!Object.keys(links).some(isOrphan)) return true;
      return replaceLinks((lockedLinks) => Object.fromEntries(Object.entries(lockedLinks).filter(([key]) => !isOrphan(key))));
    },
    forget: (machineId) => replaceLinks((links) => Object.fromEntries(Object.entries(links).filter(([key]) => key !== keyOf(machineId)))),
  };
}

export { createMachineCredentials };
export type { MachineCredentials, StoredCredential };
