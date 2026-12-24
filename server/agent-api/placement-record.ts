import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { PlacementRecordFile } from '../../shared/contracts/machines.ts';
import type { StoredPlacement } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { takeFileWriteLockInBackground } from '../file-write-lock.ts';
import { createJsonStateWriter, jsonStateLoadError, loadJsonStateFile, loadJsonStateFileSync } from '../json-file.ts';
import { configOwnedKeys } from '../machines/core/config-owned-keys.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

const LOCK_MAX_ATTEMPTS = 10;
const SAVE_RETRY_DELAYS_MS = [1000, 5000, 30_000, 120_000];

type PlacementByKey = PlacementRecordFile['placements'];
type RecordRead = { ok: true; placementByKey: PlacementByKey } | { ok: false; reason: string };

function parseRecordFile(raw: unknown): PlacementRecordFile {
  const parsed = PlacementRecordFile.safeParse(raw);
  if (parsed.success) return parsed.data;
  const { issues } = parsed.error;
  if (issues.some(({ path: [fieldName] }) => fieldName === 'version')) throw new Error('another Glimmervoid release wrote it');
  throw new Error(`it holds something this Glimmervoid release does not know at ${issues[0].path.join('.') || 'its top level'}: ${issues[0].message}`);
}

function recordReadFrom(outcome: Awaited<ReturnType<typeof loadJsonStateFile<PlacementRecordFile>>>): RecordRead {
  if (outcome.status === 'missing') return { ok: true, placementByKey: {} };
  if (outcome.status === 'loaded') return { ok: true, placementByKey: outcome.value.placements };
  return { ok: false, reason: errorMessage(jsonStateLoadError(outcome)) };
}

interface SaveQueueOptions {
  write: (listPlacements: () => StoredPlacement[]) => Promise<string | null>;
  onProblemChanged: (problem: string | null) => void;
}

function createSaveQueue({ write, onProblemChanged }: SaveQueueOptions) {
  let problem: string | null = null;
  let isWriteQueued = false;
  let writes: Promise<void> = Promise.resolve();
  let retryTimer: NodeJS.Timeout | undefined;
  let retryCount = 0;
  let retrySave: (() => void) | null = null;
  let isStopped = false;

  function noteProblem(newProblem: string | null): void {
    if (newProblem === problem) return;
    problem = newProblem;
    onProblemChanged(problem);
  }

  function retryLater(): void {
    if (isStopped || retryCount >= SAVE_RETRY_DELAYS_MS.length) return;
    retryTimer = setTimeout(() => retrySave?.(), SAVE_RETRY_DELAYS_MS[retryCount]);
    retryTimer.unref();
    retryCount += 1;
  }

  async function writeNow(listPlacements: () => StoredPlacement[]): Promise<void> {
    isWriteQueued = false;
    clearTimeout(retryTimer);
    noteProblem(await write(listPlacements));
    if (problem !== null) return retryLater();
    retryCount = 0;
  }

  function save(listPlacements: () => StoredPlacement[]): void {
    if (isWriteQueued) return;
    isWriteQueued = true;
    retrySave = () => save(listPlacements);
    writes = writes.then(() => writeNow(listPlacements));
  }

  async function settle(): Promise<void> {
    isStopped = true;
    clearTimeout(retryTimer);
    await writes;
    if (problem !== null) retrySave?.();
    await writes;
  }

  return { save, settle, noteProblem, idle: () => writes, problem: () => problem };
}

function openPlacementRecord(filePath: string, configPath: string, logger: AgentApiRuntime['logger']) {
  const { keyOf, isOwnKey } = configOwnedKeys(configPath);
  const loadPolicy = { filePath, parse: parseRecordFile, quarantine: false, includeNotDir: false };
  let writeFailure = 'the write failed';
  const writer = createJsonStateWriter({ filePath, warn: (error) => { writeFailure = errorMessage(error); } });
  let incompleteRun: { savedKeys: ReadonlySet<string> } | null = null;
  const isComplete = (): boolean => incompleteRun === null;
  const saves = createSaveQueue({
    write: (listPlacements) => write(listPlacements).catch((error: unknown) => describeUnwritable(errorMessage(error))),
    onProblemChanged: (problem) => logger.warn(`[placed-children] ${problem === null ? describeSavedAgain() : `${problem}. Until then no session starts on another machine`}`),
  });

  const describeUnreadable = (reason: string): string => `${filePath} cannot be read whole (${reason}). Repair it, or run the Glimmervoid release that wrote it. Moving it away also clears this, but can close the sessions it holds on other machines at the next restart`;
  const describeUnwritable = (reason: string): string => `${filePath} cannot be written (${reason}). Make it writable, then try again`;
  const describeSavedAgain = (): string => `${filePath} is saved again${isComplete() ? '' : '; restart Glimmervoid to hear from the sessions it held before'}`;

  function load(): StoredPlacement[] {
    const recordRead = recordReadFrom(loadJsonStateFileSync(loadPolicy));
    if (recordRead.ok) return Object.entries(recordRead.placementByKey).filter(([key]) => isOwnKey(key)).map(([, placement]) => placement);
    incompleteRun = { savedKeys: new Set() };
    saves.noteProblem(describeUnreadable(recordRead.reason));
    logger.warn(`[placed-children] Until a restart that can read ${filePath}, the sessions it holds keep running there but their news does not reach the sessions that started them`);
    return [];
  }

  function mergedWithDisk(placementByKeyOnDisk: PlacementByKey, ownPlacementByKey: PlacementByKey): PlacementByKey {
    const isKept = (key: string): boolean => !isOwnKey(key) || (incompleteRun !== null && !incompleteRun.savedKeys.has(key));
    return { ...Object.fromEntries(Object.entries(placementByKeyOnDisk).filter(([key]) => isKept(key))), ...ownPlacementByKey };
  }

  async function writeLocked(listPlacements: () => StoredPlacement[]): Promise<string | null> {
    const recordRead = recordReadFrom(await loadJsonStateFile(loadPolicy));
    if (!recordRead.ok) return describeUnreadable(recordRead.reason);
    const ownPlacementByKey = Object.fromEntries(listPlacements().map((placement) => [keyOf(placement.childId), placement]));
    const file: PlacementRecordFile = { version: 1, placements: mergedWithDisk(recordRead.placementByKey, ownPlacementByKey) };
    if (!isDeepStrictEqual(file.placements, recordRead.placementByKey)) writer.reset();
    if (!await writer.write(file, () => `${JSON.stringify(file, null, 2)}\n`)) return describeUnwritable(writeFailure);
    if (incompleteRun !== null) incompleteRun = { savedKeys: new Set(Object.keys(ownPlacementByKey)) };
    return null;
  }

  async function write(listPlacements: () => StoredPlacement[]): Promise<string | null> {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const lock = await takeFileWriteLockInBackground(filePath, { attempts: LOCK_MAX_ATTEMPTS, label: 'placed-children', warn: (message) => logger.warn(message) });
    if (lock === null) return describeUnwritable('its lock could not be taken');
    try {
      return await writeLocked(listPlacements);
    } finally {
      await lock.release();
    }
  }

  return { load, save: saves.save, settle: saves.settle, idle: saves.idle, isComplete, saveRefusal: saves.problem };
}

function createPlacementRecord({ placementRecord, logger }: Pick<AgentApiRuntime, 'placementRecord' | 'logger'>): ReturnType<typeof openPlacementRecord> {
  if (placementRecord) return openPlacementRecord(placementRecord.filePath, placementRecord.configPath, logger);
  return { load: () => [], save: () => {}, settle: () => Promise.resolve(), idle: () => Promise.resolve(), isComplete: () => true, saveRefusal: () => null };
}

export { createPlacementRecord };
