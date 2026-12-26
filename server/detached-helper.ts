import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from './child-process-safe.ts';
import { loadFileLocks } from './session-temp/session-temp-locks.ts';

const INHERITED_ENVIRONMENT_NAMES = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TZ'];
const helperStopsByLockPath = new Map<string, Promise<void>>();

function inheritedEnvironment(extraNames: readonly string[] = []): Record<string, string> {
  const entries = [...INHERITED_ENVIRONMENT_NAMES, ...extraNames].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  });
  return Object.fromEntries(entries);
}

function requireFileLocks(): NonNullable<ReturnType<typeof loadFileLocks>> {
  const locks = loadFileLocks();
  if (locks === null) throw new Error('kernel file locks are unavailable, so a running helper cannot be told apart from a stale one');
  return locks;
}

async function isHelperRunning(lockPath: string): Promise<boolean> {
  const locks = requireFileLocks();
  const lockFile = await fsp.open(lockPath, 'a+');
  try {
    if (!locks.tryLock(lockFile.fd)) return true;
    locks.unlock(lockFile.fd);
    return false;
  } finally {
    await lockFile.close();
  }
}

async function lockOnceReleased(lockPath: string): Promise<void> {
  const locks = requireFileLocks();
  const lockFile = await fsp.open(lockPath, 'a+');
  try {
    await locks.waitForLock(lockFile.fd);
    locks.unlock(lockFile.fd);
  } finally {
    await lockFile.close();
  }
}

function whenHelperStops(lockPath: string): Promise<void> {
  const pendingStop = helperStopsByLockPath.get(lockPath);
  if (pendingStop !== undefined) return pendingStop;
  const helperStop = lockOnceReleased(lockPath).finally(() => {
    helperStopsByLockPath.delete(lockPath);
  });
  helperStopsByLockPath.set(lockPath, helperStop);
  return helperStop;
}

async function hasHelperStoppedWithin(lockPath: string, timeoutMs: number): Promise<boolean> {
  const stopTimeout = new AbortController();
  const hasStopped = await Promise.race([
    whenHelperStops(lockPath).then(() => true),
    sleep(timeoutMs, false, { signal: stopTimeout.signal }).catch(() => false),
  ]);
  stopTimeout.abort();
  return hasStopped;
}

function holdHelperLock(lockPath: string): number | 'held-elsewhere' | 'unlockable' {
  const locks = loadFileLocks();
  if (locks === null) return 'unlockable';
  const lockDescriptor = fs.openSync(lockPath, 'a+');
  if (locks.tryLock(lockDescriptor)) return lockDescriptor;
  fs.closeSync(lockDescriptor);
  return 'held-elsewhere';
}

async function publishHelperAddress(addressPath: string, address: string): Promise<void> {
  const stagingPath = `${addressPath}.${process.pid}`;
  await fsp.writeFile(stagingPath, `${address}\n`, { mode: 0o600 });
  await fsp.rename(stagingPath, addressPath);
}

async function withdrawHelperAddress(addressPath: string, address: string): Promise<void> {
  const publishedText = await fsp.readFile(addressPath, 'utf8').catch(() => '');
  if (publishedText.trim() !== address) return;
  await fsp.rm(addressPath, { force: true });
}

async function spawnDetachedHelper({ stateDir, logFileName, launchCommand, environment, announcesReadyWithinMs = null }: {
  stateDir: string;
  logFileName: string;
  launchCommand: readonly string[];
  environment: Record<string, string>;
  announcesReadyWithinMs?: number | null;
}): Promise<void> {
  const logFile = await fsp.open(path.join(stateDir, logFileName), 'a', 0o600);
  try {
    const [launcher, ...launchArguments] = launchCommand;
    const helper = spawn(launcher, launchArguments, {
      cwd: stateDir,
      stdio: ['ignore', announcesReadyWithinMs === null ? logFile.fd : 'pipe', logFile.fd],
      env: environment,
      detached: true,
      windowsHide: true,
    });
    await once(helper, 'spawn');
    if (helper.stdout !== null && announcesReadyWithinMs !== null) {
      const deadline = AbortSignal.timeout(announcesReadyWithinMs);
      await Promise.race([once(helper.stdout, 'data', { signal: deadline }), once(helper.stdout, 'end', { signal: deadline })]).finally(() => helper.stdout?.destroy());
    }
    helper.unref();
  } finally {
    await logFile.close();
  }
}

export { hasHelperStoppedWithin, holdHelperLock, inheritedEnvironment, isHelperRunning, publishHelperAddress, spawnDetachedHelper, whenHelperStops, withdrawHelperAddress };
