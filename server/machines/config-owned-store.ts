import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { errorLabel } from '../../shared/text.ts';
import type { GlimmervoidStateName } from '../core/glimmervoid-state-core.ts';
import { takeFileWriteLock } from '../file-write-lock.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { loadJsonStateFile, loadJsonStateFileSync, writeJsonAtomicSync } from '../json-file.ts';
import { configOwnedKeys } from './core/config-owned-keys.ts';

const LOCK_MAX_ATTEMPTS = 10;

type RecordByKey<StoredRecord> = Readonly<Record<string, StoredRecord>>;

interface ConfigOwnedStore<StoredRecord> {
  readonly filePath: string;
  recordOf(recordByKey: RecordByKey<StoredRecord>, machineId: string): StoredRecord | null;
  read(): Promise<RecordByKey<StoredRecord> | null>;
  readSync(): RecordByKey<StoredRecord> | null;
  save(machineId: string, record: StoredRecord): boolean;
  forget(machineId: string): boolean;
  forgetAllExcept(machineIds: readonly string[]): boolean;
}

function createConfigOwnedStore<StoredRecord>({ configPath, stateName, recordSchema }: { configPath: string; stateName: GlimmervoidStateName; recordSchema: z.ZodType<StoredRecord> }): ConfigOwnedStore<StoredRecord> {
  const { keyOf, isOwnKey } = configOwnedKeys(configPath);
  const filePath = glimmervoidStatePath(stateName);
  const fileSchema = z.record(z.string(), recordSchema);
  const loadPolicy = { filePath, parse: (raw: unknown) => fileSchema.safeParse(raw).data ?? null, quarantine: false, includeNotDir: false };

  function recordsFrom(outcome: Awaited<ReturnType<typeof loadJsonStateFile<RecordByKey<StoredRecord>>>>): RecordByKey<StoredRecord> | null {
    if (outcome.status === 'missing') return {};
    return outcome.status === 'loaded' ? outcome.value : null;
  }

  const readSync = (): RecordByKey<StoredRecord> | null => recordsFrom(loadJsonStateFileSync(loadPolicy));

  function replaceRecords(changedRecords: (recordByKey: RecordByKey<StoredRecord>) => RecordByKey<StoredRecord>): boolean {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const lock = takeFileWriteLock(filePath, { attempts: LOCK_MAX_ATTEMPTS, label: 'machines', warn: console.warn });
    if (lock === null) return false;
    try {
      const recordByKey = readSync();
      if (recordByKey === null) return false;
      writeJsonAtomicSync(filePath, changedRecords(recordByKey), { mode: 0o600 });
      return true;
    } catch (error) {
      console.warn(`[machines] ${filePath} was not written: ${errorLabel(error)}`);
      return false;
    } finally {
      lock.release();
    }
  }

  return {
    filePath,
    recordOf: (recordByKey, machineId) => (Object.hasOwn(recordByKey, keyOf(machineId)) ? recordByKey[keyOf(machineId)] : null),
    read: async () => recordsFrom(await loadJsonStateFile(loadPolicy)),
    readSync,
    save: (machineId, record) => replaceRecords((recordByKey) => ({ ...recordByKey, [keyOf(machineId)]: record })),
    forget: (machineId) => replaceRecords((recordByKey) => Object.fromEntries(Object.entries(recordByKey).filter(([key]) => key !== keyOf(machineId)))),
    forgetAllExcept: (machineIds) => {
      const keptKeys = new Set(machineIds.map(keyOf));
      const isOrphan = (key: string): boolean => isOwnKey(key) && !keptKeys.has(key);
      const recordByKey = readSync();
      if (recordByKey === null) return false;
      if (!Object.keys(recordByKey).some(isOrphan)) return true;
      return replaceRecords((lockedRecords) => Object.fromEntries(Object.entries(lockedRecords).filter(([key]) => !isOrphan(key))));
    },
  };
}

export { createConfigOwnedStore };
