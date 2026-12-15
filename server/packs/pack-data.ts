import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PACK_FILE_NAME } from '../../shared/contracts/pack.ts';
import { PackStoreData, isHostWrittenStoreKey, jobStoreKey, packStoreAfterSet, packStoreSizeError } from '../../shared/contracts/pack-bridge.ts';
import type { PackEngineView } from '../../shared/contracts/pack-bridge.ts';
import { ENGINE_STATE_MAX_BYTES } from '../../shared/contracts/pack-engine.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { loadJsonStateFile, writeTextAtomic } from '../json-file.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';

const PACK_DATA_DIR_NAME = 'pack-data';
const DATA_FILE_SUFFIX = '.json';
const ENGINE_FILE_SUFFIX = `.engine${DATA_FILE_SUFFIX}`;
const ENGINE_STATE_FILE_KEY = 'state';
const ENGINE_ERROR_FILE_KEY = 'error';

const PackDataFile = z.strictObject({ packDir: z.string().min(1), data: PackStoreData });
type PackDataFile = z.infer<typeof PackDataFile>;
type PackDataRead = { ok: true; data: PackStoreData } | { ok: false; error: string };
type PackStoreRead = { ok: true; data: PackStoreData; engine: PackEngineView } | { ok: false; error: string };
type PackDataWrite = { ok: true } | { ok: false; error: string };
type DataFileRead = { ok: true; file: PackDataFile | null } | { ok: false; error: string };
type StoreChange = { key: string; value: unknown };

function packNameOfDataFile(fileName: string): string {
  return fileName.slice(0, fileName.indexOf('.'));
}

function engineViewOf(engineData: PackStoreData): PackEngineView {
  const error = engineData[ENGINE_ERROR_FILE_KEY];
  return { state: engineData[ENGINE_STATE_FILE_KEY] ?? null, error: typeof error === 'string' ? error : null };
}

function engineSizeError(packName: string, engineData: PackStoreData): string | null {
  if (Buffer.byteLength(JSON.stringify(engineData[ENGINE_STATE_FILE_KEY] ?? null)) <= ENGINE_STATE_MAX_BYTES) return null;
  return `the engine state of ${packName} would pass ${ENGINE_STATE_MAX_BYTES} bytes`;
}

export function createPackData({ homeDir, panelPackDir, packDirInUse = () => null, onWritten = () => {}, onEngineWritten = () => {} }: { homeDir: string; panelPackDir: (packName: string) => string | null; packDirInUse?: (packName: string) => string | null; onWritten?: (packName: string, key: string, value: unknown) => void; onEngineWritten?: (packName: string, engine: PackEngineView) => void }) {
  const storeTasks = createKeyedSerialQueue();
  const dataDir = path.join(homeDir, PACK_DATA_DIR_NAME);
  const dataPathOf = (packName: string) => path.join(dataDir, `${packName}${DATA_FILE_SUFFIX}`);
  const enginePathOf = (packName: string) => path.join(dataDir, `${packName}${ENGINE_FILE_SUFFIX}`);

  async function readDataFile(filePath: string): Promise<DataFileRead> {
    const outcome = await loadJsonStateFile({ filePath, parse: (raw) => PackDataFile.safeParse(raw).data ?? null });
    if (outcome.status === 'loaded') return { ok: true, file: outcome.value };
    if (outcome.status === 'missing' || outcome.status === 'quarantined') return { ok: true, file: null };
    return { ok: false, error: `${filePath} could not be read: ${errorMessage(outcome.error)}` };
  }

  async function readOwnedData(filePath: string, packDir: string): Promise<PackDataRead> {
    const read = await readDataFile(filePath);
    if (!read.ok) return read;
    const ownedFile = read.file?.packDir === packDir ? read.file : null;
    return { ok: true, data: ownedFile?.data ?? {} };
  }

  function get(packName: string): Promise<PackStoreRead> {
    return storeTasks.run(packName, async () => {
      const packDir = panelPackDir(packName);
      if (packDir === null) return { ok: false, error: `${packName} is not an approved pack with panels` };
      const [ownData, engineData] = await Promise.all([readOwnedData(dataPathOf(packName), packDir), readOwnedData(enginePathOf(packName), packDir)]);
      if (!ownData.ok) return ownData;
      if (!engineData.ok) return engineData;
      return { ok: true, data: ownData.data, engine: engineViewOf(engineData.data) };
    });
  }

  async function writeChanges(packName: string, changes: readonly StoreChange[], { filePath, packDir, isUnchangedSkipped, sizeErrorOf, announce }: { filePath: string; packDir: string; isUnchangedSkipped: boolean; sizeErrorOf: (packName: string, data: PackStoreData) => string | null; announce: (changed: readonly StoreChange[], next: PackStoreData) => void }): Promise<PackDataWrite> {
    const current = await readOwnedData(filePath, packDir);
    if (!current.ok) return current;
    const changed = changes.filter(({ key, value }) => !isUnchangedSkipped || JSON.stringify(current.data[key] ?? null) !== JSON.stringify(value ?? null));
    if (changed.length === 0) return { ok: true };
    const next = changed.reduce((data, { key, value }) => packStoreAfterSet(data, key, value), current.data);
    const sizeError = sizeErrorOf(packName, next);
    if (sizeError !== null) return { ok: false, error: sizeError };
    try {
      await writeTextAtomic(filePath, `${JSON.stringify({ packDir, data: next } satisfies PackDataFile)}\n`, { mkdir: true });
    } catch (error) {
      return { ok: false, error: `Could not save ${filePath}: ${errorMessage(error)}` };
    }
    announce(changed, next);
    return { ok: true };
  }

  function saveOwnKey(packName: string, change: StoreChange, packDirOf: (packName: string) => string | null): Promise<PackDataWrite> {
    return storeTasks.run(packName, async () => {
      const packDir = packDirOf(packName);
      if (packDir === null) return { ok: false, error: `${packName} is not an approved pack with panels` };
      return writeChanges(packName, [change], { filePath: dataPathOf(packName), packDir, isUnchangedSkipped: false, sizeErrorOf: packStoreSizeError, announce: (changed) => {
        for (const { key, value } of changed) onWritten(packName, key, value ?? null);
      } });
    });
  }

  function set(packName: string, key: string, value: unknown): Promise<PackDataWrite> {
    if (isHostWrittenStoreKey(key)) return Promise.resolve({ ok: false, error: `${key} holds what a job or the engine of the pack wrote, which a panel cannot change` });
    return saveOwnKey(packName, { key, value }, panelPackDir);
  }

  function setFromJob(packName: string, jobId: string, value: unknown): Promise<PackDataWrite> {
    return saveOwnKey(packName, { key: jobStoreKey(jobId), value }, packDirInUse);
  }

  function readEngineState(packName: string, packDir: string): Promise<{ ok: true; state: unknown } | { ok: false; error: string }> {
    return storeTasks.run(packName, async () => {
      const read = await readOwnedData(enginePathOf(packName), packDir);
      return read.ok ? { ok: true, state: read.data[ENGINE_STATE_FILE_KEY] ?? null } : read;
    });
  }

  function writeEngineKeys(packName: string, packDir: string, changes: readonly StoreChange[]): Promise<PackDataWrite> {
    return storeTasks.run(packName, () => writeChanges(packName, changes, { filePath: enginePathOf(packName), packDir, isUnchangedSkipped: true, sizeErrorOf: engineSizeError, announce: (_changed, next) => onEngineWritten(packName, engineViewOf(next)) }));
  }

  function saveEngineState(packName: string, packDir: string, state: unknown): Promise<PackDataWrite> {
    return writeEngineKeys(packName, packDir, [{ key: ENGINE_STATE_FILE_KEY, value: state }, { key: ENGINE_ERROR_FILE_KEY, value: null }]);
  }

  function saveEngineError(packName: string, packDir: string, error: string): Promise<PackDataWrite> {
    return writeEngineKeys(packName, packDir, [{ key: ENGINE_ERROR_FILE_KEY, value: error }]);
  }

  async function forgetIfPackRemoved(filePath: string): Promise<void> {
    const read = await readDataFile(filePath);
    if (!read.ok || read.file === null) return;
    const isManifestGone = await fs.promises.access(path.join(read.file.packDir, PACK_FILE_NAME)).then(() => false, isMissingFileError);
    if (isManifestGone) await fs.promises.rm(filePath, { force: true });
  }

  async function forgetRemovedPacks(): Promise<void> {
    const fileNames = await fs.promises.readdir(dataDir).catch((error: unknown) => (isMissingFileError(error) ? [] : Promise.reject(error)));
    const dataFileNames = fileNames.filter((fileName) => fileName.endsWith(DATA_FILE_SUFFIX));
    await Promise.all(dataFileNames.map((fileName) => storeTasks.run(packNameOfDataFile(fileName), () => forgetIfPackRemoved(path.join(dataDir, fileName)))));
  }

  return { get, set, setFromJob, readEngineState, saveEngineState, saveEngineError, forgetRemovedPacks };
}

export type PackData = ReturnType<typeof createPackData>;
