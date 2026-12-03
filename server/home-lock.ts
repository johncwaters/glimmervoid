import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { clock } from '../shared/clock.ts';
import { isMissingFileError } from '../shared/text.ts';
import {
  HANDOFF_FROM_PID_ENV,
  HOME_LOCK_FILE_NAME,
  HOME_LOCK_HANDOFF_WAIT_MS,
  HOME_LOCK_METADATA_FILE_NAME,
  formatConfigFolderLockRefusal,
  formatHomeLockRefusal,
  formatSessionHomeRefusal,
  formatSharedHomeNotice,
  formatUnlockableConfigFolderNotice,
  isOperatorDefaultHome,
  isSharedHomeAllowed,
  parseHandoffFromPid,
  parseHomeLockHolder,
  sessionMarkerIn,
} from './core/home-lock-core.ts';
import type { HomeLockHolder } from './core/home-lock-core.ts';
import { glimmervoidHomeDir } from './core/config-path-core.ts';
import { writeJsonAtomicSync } from './json-file.ts';
import { loadFileLocks } from './session-temp/session-temp-locks.ts';

type FileLocks = NonNullable<ReturnType<typeof loadFileLocks>>;

interface HomeLockHandle {
  readonly mode: 'exclusive' | 'shared' | 'unlocked';
  updatePort(port: number): void;
  release(): void;
}

interface AcquireHomeLockOptions {
  homeDir: string;
  port: number | null;
  env?: Record<string, string | undefined>;
  startedAt?: string;
  handoffWaitMs?: number;
  log?: Pick<Console, 'warn'>;
}

const HOME_DIR_MODE = 0o700;
const LOCK_METADATA_MODE = 0o600;
const HANDOFF_POLL_INTERVAL_MS = 25;
const HOME_LOCKED_ERROR_CODE = 'GLIMMERVOID_HOME_LOCKED';
const SESSION_HOME_ERROR_CODE = 'GLIMMERVOID_SESSION_ON_OPERATOR_HOME';
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const bootHomeLocksByDir = new Map<string, HomeLockHandle>();

interface ProcessHold {
  handle: HomeLockHandle;
  holderCount: number;
}

const processHoldsByStateDirs = new Map<string, ProcessHold>();

function lockFilePath(homeDir: string): string {
  return path.join(homeDir, HOME_LOCK_FILE_NAME);
}

function metadataFilePath(homeDir: string): string {
  return path.join(homeDir, HOME_LOCK_METADATA_FILE_NAME);
}

function readHomeLockHolder(homeDir: string): HomeLockHolder | null {
  try {
    return parseHomeLockHolder(fs.readFileSync(metadataFilePath(homeDir), 'utf8'));
  } catch {
    return null;
  }
}

function writeHomeLockHolder(homeDir: string, holder: HomeLockHolder): void {
  writeJsonAtomicSync(metadataFilePath(homeDir), holder, { mode: LOCK_METADATA_MODE, enforceMode: true });
}

function homeLockRefusalError(heldDir: HeldStateDir, holder: HomeLockHolder | null): Error & { glimmervoidBoot: true; code: string } {
  const message = heldDir.isConfigFolder
    ? formatConfigFolderLockRefusal({ configFolder: heldDir.stateDir, holder })
    : formatHomeLockRefusal({ homeDir: heldDir.stateDir, holder });
  return Object.assign(new Error(message), {
    glimmervoidBoot: true as const,
    code: HOME_LOCKED_ERROR_CODE,
  });
}

function isHomeLockRefusal(error: unknown): error is Error & { glimmervoidBoot: true; code: string } {
  if (!(error instanceof Error)) return false;
  if (!('code' in error) || (error.code !== HOME_LOCKED_ERROR_CODE && error.code !== SESSION_HOME_ERROR_CODE)) return false;
  return 'glimmervoidBoot' in error && error.glimmervoidBoot === true;
}

function passwdHomeOrNull(): string | null {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
}

function operatorDefaultHomeDirs(): string[] {
  const passwdHome = passwdHomeOrNull();
  const homeDirectories = passwdHome === null ? [os.homedir()] : [os.homedir(), passwdHome];
  return homeDirectories.map((homeDirectory) => glimmervoidHomeDir(homeDirectory, {}));
}

function stateDirsOf(homeDir: string, env: Record<string, string | undefined>): string[] {
  const configPath = env.GLIMMERVOID_CONFIG;
  if (!configPath) return [homeDir];
  return [homeDir, path.dirname(path.resolve(configPath))];
}

function refuseSessionStartOnOperatorHome(homeDir: string, env: Record<string, string | undefined>): void {
  const marker = sessionMarkerIn(env);
  if (marker === null) return;
  const defaultHomeIdentities = operatorDefaultHomeDirs().map(folderIdentityOf);
  const operatorHomeDir = stateDirsOf(homeDir, env).find((stateDir) => isOperatorDefaultHome(folderIdentityOf(stateDir), defaultHomeIdentities));
  if (operatorHomeDir === undefined) return;
  throw Object.assign(new Error(formatSessionHomeRefusal({ homeDir: operatorHomeDir, marker })), {
    glimmervoidBoot: true as const,
    code: SESSION_HOME_ERROR_CODE,
  });
}

function tryOpenExistingLockFile(filePath: string): number | null {
  try {
    return fs.openSync(filePath, 'r+');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function tryAcquireExclusiveDescriptor(locks: FileLocks, homeDir: string): number | null {
  const targetPath = lockFilePath(homeDir);
  const existingDescriptor = tryOpenExistingLockFile(targetPath);
  if (existingDescriptor !== null) {
    if (locks.tryLock(existingDescriptor)) return existingDescriptor;
    fs.closeSync(existingDescriptor);
    return null;
  }
  fs.mkdirSync(homeDir, { recursive: true, mode: HOME_DIR_MODE });
  const createdDescriptor = fs.openSync(targetPath, 'a+');
  if (locks.tryLock(createdDescriptor)) return createdDescriptor;
  fs.closeSync(createdDescriptor);
  return null;
}

interface HeldStateDir {
  stateDir: string;
  isConfigFolder: boolean;
}

interface LockedStateDir {
  stateDir: string;
  descriptor: number;
}

const UNWRITABLE_FOLDER_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

function symlinkTargetOrNull(linkPath: string): string | null {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return null;
  }
}

function folderIdentityOf(folder: string): string {
  const resolvedFolder = path.resolve(folder);
  try {
    return fs.realpathSync(resolvedFolder);
  } catch (error) {
    if (!isMissingFileError(error)) return resolvedFolder;
    const danglingLinkTarget = symlinkTargetOrNull(resolvedFolder);
    if (danglingLinkTarget !== null) return folderIdentityOf(path.resolve(path.dirname(resolvedFolder), danglingLinkTarget));
    const parentFolder = path.dirname(resolvedFolder);
    if (parentFolder === resolvedFolder) return resolvedFolder;
    return path.join(folderIdentityOf(parentFolder), path.basename(resolvedFolder));
  }
}

function stateDirsToLock(homeDir: string, env: Record<string, string | undefined>): HeldStateDir[] {
  const homeIdentity = folderIdentityOf(homeDir);
  const configFolders = stateDirsOf(homeDir, env).slice(1).filter((stateDir) => folderIdentityOf(stateDir) !== homeIdentity);
  return [{ stateDir: homeDir, isConfigFolder: false }, ...configFolders.map((stateDir) => ({ stateDir, isConfigFolder: true }))];
}

function isUnwritableFolderError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && UNWRITABLE_FOLDER_ERROR_CODES.has(error.code);
}

function tryAcquireStateDir(locks: FileLocks, stateDir: HeldStateDir, log: Pick<Console, 'warn'>): number | null | 'skipped' {
  try {
    return tryAcquireExclusiveDescriptor(locks, stateDir.stateDir);
  } catch (error) {
    if (!stateDir.isConfigFolder || !isUnwritableFolderError(error)) throw error;
    log.warn(formatUnlockableConfigFolderNotice({ configFolder: stateDir.stateDir, reason: error.code }));
    return 'skipped';
  }
}

function tryAcquireStateDirs(locks: FileLocks, stateDirs: readonly HeldStateDir[], log: Pick<Console, 'warn'>): { lockedDirs: LockedStateDir[] } | { heldDir: HeldStateDir } {
  const lockedDirs: LockedStateDir[] = [];
  const releaseTaken = () => {
    for (const lockedDir of lockedDirs) releaseDescriptor(locks, lockedDir.descriptor);
  };
  for (const stateDir of stateDirs) {
    let descriptor: number | null | 'skipped';
    try {
      descriptor = tryAcquireStateDir(locks, stateDir, log);
    } catch (error) {
      releaseTaken();
      throw error;
    }
    if (descriptor === 'skipped') continue;
    if (descriptor === null) {
      releaseTaken();
      return { heldDir: stateDir };
    }
    lockedDirs.push({ stateDir: stateDir.stateDir, descriptor });
  }
  return { lockedDirs };
}

function createLocklessHomeHandle(mode: 'shared' | 'unlocked'): HomeLockHandle {
  return {
    mode,
    updatePort() {},
    release() {},
  };
}

function sharedHandleWhenLocksUnavailable(log: Pick<Console, 'warn'>): HomeLockHandle {
  log.warn('[glimmervoid] Home lock disabled: fs-native-extensions could not load.');
  return createLocklessHomeHandle('unlocked');
}

function releaseDescriptor(locks: FileLocks, descriptor: number): void {
  try {
    locks.unlock(descriptor);
  } catch {
  } finally {
    try {
      fs.closeSync(descriptor);
    } catch {
    }
  }
}

function releaseStateDirs(locks: FileLocks, lockedDirs: readonly LockedStateDir[]): void {
  for (const { stateDir, descriptor } of lockedDirs) {
    try {
      fs.rmSync(metadataFilePath(stateDir), { force: true });
    } catch {
    }
    releaseDescriptor(locks, descriptor);
  }
}

function writeHolderInEach(lockedDirs: readonly LockedStateDir[], holder: HomeLockHolder): void {
  for (const { stateDir } of lockedDirs) writeHomeLockHolder(stateDir, holder);
}

function createExclusiveHomeHandle(locks: FileLocks, lockedDirs: readonly LockedStateDir[], initialPort: number | null, startedAt: string): HomeLockHandle {
  let isReleased = false;
  let currentPort = initialPort;
  try {
    writeHolderInEach(lockedDirs, { pid: process.pid, port: currentPort, startedAt });
  } catch (error) {
    releaseStateDirs(locks, lockedDirs);
    throw error;
  }

  return {
    mode: 'exclusive',
    updatePort(nextPort: number): void {
      if (isReleased || nextPort === currentPort) return;
      currentPort = nextPort;
      try {
        writeHolderInEach(lockedDirs, { pid: process.pid, port: currentPort, startedAt });
      } catch {
      }
    },
    release(): void {
      if (isReleased) return;
      isReleased = true;
      releaseStateDirs(locks, lockedDirs);
    },
  };
}

function stateDirsKeyOf(stateDirs: readonly HeldStateDir[]): string {
  return stateDirs.map((heldDir) => folderIdentityOf(heldDir.stateDir)).join('\n');
}

function holderHandleOn(stateDirsKey: string, hold: ProcessHold): HomeLockHandle {
  hold.holderCount += 1;
  let isReleased = false;
  return {
    mode: hold.handle.mode,
    updatePort(nextPort: number): void {
      if (!isReleased) hold.handle.updatePort(nextPort);
    },
    release(): void {
      if (isReleased) return;
      isReleased = true;
      hold.holderCount -= 1;
      if (hold.holderCount > 0) return;
      processHoldsByStateDirs.delete(stateDirsKey);
      hold.handle.release();
    },
  };
}

function heldInThisProcess(stateDirsKey: string, exclusiveHandle: HomeLockHandle): HomeLockHandle {
  const hold: ProcessHold = { handle: exclusiveHandle, holderCount: 0 };
  processHoldsByStateDirs.set(stateDirsKey, hold);
  return holderHandleOn(stateDirsKey, hold);
}

function consumeHandoffFromPid(env: Record<string, string | undefined>): number | null {
  const handoffFromPid = parseHandoffFromPid(env);
  if (handoffFromPid !== null && env === process.env) delete env[HANDOFF_FROM_PID_ENV];
  return handoffFromPid;
}

function shouldWaitForPredecessor(handoffFromPid: number | null, holder: HomeLockHolder | null): boolean {
  if (handoffFromPid === null) return false;
  return holder === null || holder.pid === handoffFromPid;
}

function handleHeldHomeLock(heldDir: HeldStateDir, env: Record<string, string | undefined>, log: Pick<Console, 'warn'>): HomeLockHandle {
  const holder = readHomeLockHolder(heldDir.stateDir);
  if (isSharedHomeAllowed(env)) {
    log.warn(formatSharedHomeNotice({ homeDir: heldDir.stateDir, holder }));
    return createLocklessHomeHandle('shared');
  }
  throw homeLockRefusalError(heldDir, holder);
}

function acquireHomeLockSync({
  homeDir,
  port,
  env = process.env,
  startedAt = clock.now().toISOString(),
  handoffWaitMs = HOME_LOCK_HANDOFF_WAIT_MS,
  log = console,
}: AcquireHomeLockOptions): HomeLockHandle {
  const resolvedHomeDir = path.resolve(homeDir);
  refuseSessionStartOnOperatorHome(resolvedHomeDir, env);
  const handoffFromPid = consumeHandoffFromPid(env);
  const locks = loadFileLocks();
  if (locks === null) return sharedHandleWhenLocksUnavailable(log);

  const stateDirs = stateDirsToLock(resolvedHomeDir, env);
  const stateDirsKey = stateDirsKeyOf(stateDirs);
  const existingHold = processHoldsByStateDirs.get(stateDirsKey);
  if (existingHold !== undefined) return holderHandleOn(stateDirsKey, existingHold);
  let attempt = tryAcquireStateDirs(locks, stateDirs, log);
  if ('lockedDirs' in attempt) return heldInThisProcess(stateDirsKey, createExclusiveHomeHandle(locks, attempt.lockedDirs, port, startedAt));

  if (handoffFromPid !== null) {
    const deadlineMs = clock.nowMs() + handoffWaitMs;
    while (clock.nowMs() < deadlineMs) {
      if (!shouldWaitForPredecessor(handoffFromPid, readHomeLockHolder(attempt.heldDir.stateDir))) break;
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, HANDOFF_POLL_INTERVAL_MS);
      attempt = tryAcquireStateDirs(locks, stateDirs, log);
      if ('lockedDirs' in attempt) return heldInThisProcess(stateDirsKey, createExclusiveHomeHandle(locks, attempt.lockedDirs, port, startedAt));
    }
  }

  return handleHeldHomeLock(attempt.heldDir, env, log);
}

async function acquireHomeLockAsync({
  homeDir,
  port,
  env = process.env,
  startedAt = clock.now().toISOString(),
  handoffWaitMs = HOME_LOCK_HANDOFF_WAIT_MS,
  log = console,
}: AcquireHomeLockOptions): Promise<HomeLockHandle> {
  const resolvedHomeDir = path.resolve(homeDir);
  refuseSessionStartOnOperatorHome(resolvedHomeDir, env);
  const handoffFromPid = consumeHandoffFromPid(env);
  const locks = loadFileLocks();
  if (locks === null) return sharedHandleWhenLocksUnavailable(log);

  const stateDirs = stateDirsToLock(resolvedHomeDir, env);
  const stateDirsKey = stateDirsKeyOf(stateDirs);
  const existingHold = processHoldsByStateDirs.get(stateDirsKey);
  if (existingHold !== undefined) return holderHandleOn(stateDirsKey, existingHold);
  let attempt = tryAcquireStateDirs(locks, stateDirs, log);
  if ('lockedDirs' in attempt) return heldInThisProcess(stateDirsKey, createExclusiveHomeHandle(locks, attempt.lockedDirs, port, startedAt));

  if (handoffFromPid !== null) {
    const deadlineMs = clock.nowMs() + handoffWaitMs;
    while (clock.nowMs() < deadlineMs) {
      if (!shouldWaitForPredecessor(handoffFromPid, readHomeLockHolder(attempt.heldDir.stateDir))) break;
      await sleep(HANDOFF_POLL_INTERVAL_MS);
      attempt = tryAcquireStateDirs(locks, stateDirs, log);
      if ('lockedDirs' in attempt) return heldInThisProcess(stateDirsKey, createExclusiveHomeHandle(locks, attempt.lockedDirs, port, startedAt));
    }
  }

  return handleHeldHomeLock(attempt.heldDir, env, log);
}

function registerBootHomeLock(homeDir: string, handle: HomeLockHandle): void {
  bootHomeLocksByDir.set(path.resolve(homeDir), handle);
}

function claimBootHomeLock(homeDir: string): HomeLockHandle | null {
  const resolvedHomeDir = path.resolve(homeDir);
  const handle = bootHomeLocksByDir.get(resolvedHomeDir) ?? null;
  if (handle !== null) bootHomeLocksByDir.delete(resolvedHomeDir);
  return handle;
}

export {
  acquireHomeLockAsync,
  acquireHomeLockSync,
  claimBootHomeLock,
  folderIdentityOf,
  isHomeLockRefusal,
  registerBootHomeLock,
};
export type { HomeLockHandle };
