import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorLabel } from '../shared/text.ts';
import { sleepSync } from './json-file.ts';
import { loadFileLocks } from './session-temp/session-temp-locks.ts';

type FileLocks = NonNullable<ReturnType<typeof loadFileLocks>>;

const LOCK_RETRY_MS = 50;
const LOCK_FILE_SUFFIX = '.flock';

interface HeldFileWriteLock {
  release: () => void;
}

interface HeldBackgroundFileWriteLock {
  release: () => void | Promise<void>;
}

interface FileWriteLockOptions {
  attempts: number;
  requireLock?: boolean;
  label: string;
  warn: (message: string) => void;
}

const UNLOCKED_WRITE: HeldFileWriteLock = { release: () => {} };
const labelsWarnedWithoutLocks = new Set<string>();

function lockPathFor(filePath: string): string {
  return `${filePath}${LOCK_FILE_SUFFIX}`;
}

function heldLockOn(descriptor: number, { label, warn }: FileWriteLockOptions): HeldFileWriteLock {
  return {
    release: () => {
      try {
        loadFileLocks()?.unlock(descriptor);
      } catch (err) {
        warn(`[${label}] Could not release the write lock: ${errorLabel(err)}`);
      }
      try {
        fs.closeSync(descriptor);
      } catch (err) {
        warn(`[${label}] Could not close the write lock file: ${errorLabel(err)}`);
      }
    },
  };
}

function writeWithoutLock({ label, warn, requireLock }: FileWriteLockOptions, reason: string): HeldFileWriteLock | null {
  if (requireLock) {
    warn(`[${label}] Skipping write without a lock: ${reason}`);
    return null;
  }
  if (!labelsWarnedWithoutLocks.has(label)) warn(`[${label}] Writing without a lock: ${reason}`);
  labelsWarnedWithoutLocks.add(label);
  return UNLOCKED_WRITE;
}

function lockOnceFree(locks: FileLocks, descriptor: number, options: FileWriteLockOptions): HeldFileWriteLock | null {
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    if (locks.tryLock(descriptor)) return heldLockOn(descriptor, options);
    if (attempt < options.attempts) sleepSync(LOCK_RETRY_MS);
  }
  return null;
}

async function lockInBackgroundOnceFree(locks: FileLocks, lockFile: fs.promises.FileHandle, { attempts }: FileWriteLockOptions): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (locks.tryLock(lockFile.fd)) return true;
    if (attempt < attempts) await sleep(LOCK_RETRY_MS);
  }
  return false;
}

async function closeLockFile(lockFile: fs.promises.FileHandle, { label, warn }: FileWriteLockOptions): Promise<void> {
  try {
    await lockFile.close();
  } catch (err) {
    warn(`[${label}] Could not close the write lock file: ${errorLabel(err)}`);
  }
}

async function takeFileWriteLockInBackground(filePath: string, options: FileWriteLockOptions): Promise<HeldBackgroundFileWriteLock | null> {
  const locks = loadFileLocks();
  if (locks === null) return writeWithoutLock(options, 'fs-native-extensions could not load');
  let lockFile: fs.promises.FileHandle;
  try {
    lockFile = await fs.promises.open(lockPathFor(filePath), 'a+', 0o600);
  } catch (err) {
    options.warn(`[${options.label}] Could not take the write lock: ${errorLabel(err)}`);
    return null;
  }
  try {
    if (await lockInBackgroundOnceFree(locks, lockFile, options)) return { release: () => closeLockFile(lockFile, options) };
    await closeLockFile(lockFile, options);
    return null;
  } catch (err) {
    await closeLockFile(lockFile, options);
    return writeWithoutLock(options, `the file system refused the lock (${errorLabel(err)})`);
  }
}

function takeFileWriteLock(filePath: string, options: FileWriteLockOptions): HeldFileWriteLock | null {
  const locks = loadFileLocks();
  if (locks === null) return writeWithoutLock(options, 'fs-native-extensions could not load');
  let descriptor: number;
  try {
    descriptor = fs.openSync(lockPathFor(filePath), 'a+', 0o600);
  } catch (err) {
    options.warn(`[${options.label}] Could not take the write lock: ${errorLabel(err)}`);
    return null;
  }
  try {
    const heldLock = lockOnceFree(locks, descriptor, options);
    if (heldLock === null) fs.closeSync(descriptor);
    return heldLock;
  } catch (err) {
    fs.closeSync(descriptor);
    return writeWithoutLock(options, `the file system refused the lock (${errorLabel(err)})`);
  }
}

export { LOCK_RETRY_MS as FILE_WRITE_LOCK_RETRY_MS, takeFileWriteLock, takeFileWriteLockInBackground };
export type { HeldFileWriteLock };
