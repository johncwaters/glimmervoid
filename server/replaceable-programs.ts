import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { shippedProgramFileNames } from './core/runtime-paths.ts';
import { isProcessRunning } from './process-running.ts';

const SET_ASIDE_FILE_RE = /^glimmervoid.*\.exe\.(?:running|fresh|partial)-(\d+)-[0-9a-f]{8}$/i;

interface ReplaceablePrograms {
  restore(): Promise<void>;
}

interface SetAsideProgram {
  programPath: string;
  runningPath: string;
  partialPath: string;
}

const TRANSIENT_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 12;
const RENAME_BASE_DELAY_MS = 50;

function isTransientRenameError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return typeof error.code === 'string' && TRANSIENT_RENAME_CODES.has(error.code);
}

async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      await fs.promises.rename(fromPath, toPath);
      return;
    } catch (error) {
      if (!isTransientRenameError(error) || attempt === RENAME_MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_BASE_DELAY_MS * attempt));
    }
  }
}

async function setAside(programPath: string, runId: string): Promise<SetAsideProgram> {
  const freshPath = `${programPath}.fresh-${runId}`;
  const runningPath = `${programPath}.running-${runId}`;
  await fs.promises.copyFile(programPath, freshPath);
  await renameWithRetry(programPath, runningPath);
  try {
    await renameWithRetry(freshPath, programPath);
  } catch (error) {
    await renameWithRetry(runningPath, programPath);
    throw error;
  }
  return { programPath, runningPath, partialPath: `${programPath}.partial-${runId}` };
}

async function putBack({ programPath, runningPath, partialPath }: SetAsideProgram): Promise<void> {
  await fs.promises.access(runningPath);
  await renameWithRetry(programPath, partialPath).catch(() => {});
  await renameWithRetry(runningPath, programPath);
}

async function makeProgramsReplaceable(folder: string): Promise<ReplaceablePrograms> {
  await removeReplacedPrograms(folder);
  const runId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const shippedFileNames = new Set(shippedProgramFileNames('win32').map((fileName) => fileName.toLowerCase()));
  const programNames = (await fs.promises.readdir(folder)).filter((fileName) => shippedFileNames.has(fileName.toLowerCase()));
  const setAsidePrograms: SetAsideProgram[] = [];
  const restore = async (): Promise<void> => {
    const outcomes = await Promise.allSettled(setAsidePrograms.map(putBack));
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure) throw failure.reason;
  };
  try {
    for (const programName of programNames) setAsidePrograms.push(await setAside(path.join(folder, programName), runId));
  } catch (error) {
    await restore();
    throw error;
  }
  return { restore };
}

function isLeftOver(fileName: string): boolean {
  const setAsideFile = SET_ASIDE_FILE_RE.exec(fileName);
  if (!setAsideFile) return false;
  const ownerProcessId = Number(setAsideFile[1]);
  return ownerProcessId === process.pid || !isProcessRunning(ownerProcessId);
}

async function removeReplacedPrograms(folder: string): Promise<void> {
  const fileNames = await fs.promises.readdir(folder).catch((): string[] => []);
  const setAsideNames = fileNames.filter(isLeftOver);
  await Promise.allSettled(setAsideNames.map((fileName) => fs.promises.rm(path.join(folder, fileName), { force: true })));
}

export { makeProgramsReplaceable, removeReplacedPrograms };
export type { ReplaceablePrograms };
