import fs from 'node:fs';
import { errorLabel } from '../shared/text.ts';
import { sleepSync } from './json-file.ts';
import { loadFileLocks } from './session-temp/session-temp-locks.ts';

type FileLocks = NonNullable<ReturnType<typeof loadFileLocks>>;

const LOCK_RETRY_MS = 50;
const LOCK_FILE_SUFFIX = '.flock';

interface HeldFileWriteLock {
  release: () => void;
}

interface FileWriteLockOptions {
  attempts: number;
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

function writeWithoutLock({ label, warn }: FileWriteLockOptions, reason: string): HeldFileWriteLock {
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

export { LOCK_RETRY_MS as FILE_WRITE_LOCK_RETRY_MS, takeFileWriteLock };
export type { HeldFileWriteLock };
