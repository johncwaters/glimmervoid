import { readFile, readdir, readlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { listChildProcessIds } from '../../session/window-change-signal.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import { execFileAsync } from '../child-process-safe.ts';
import { parseCwdTable, parseProcessTable } from '../lanes/core/lane-reaper-core.ts';
import {
  extractPtyLoopbackPorts,
  isCwdInsideSessionRoots,
  isDescendantPid,
  isFilesystemRoot,
  parseLsofListeners,
  parseProcNetTcp,
  parseWindowsNetstatListeners,
  parseWindowsProcessRows,
  selectSessionCandidatePorts,
} from './core/session-dev-server-core.ts';
import type { AttributedListeningSocket, ProcNetListener } from './core/session-dev-server-core.ts';

const MAX_PTY_SCAN_CHARS = 128 * 1024;
const SCAN_TIMEOUT_MS = 3000;
const SCAN_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_SCANNED_PIDS = 4096;
const MAX_LISTENING_PIDS = 256;
const MAX_DESCENDANT_PIDS = 512;
const MAX_FDS_PER_PID = 1024;
const PID_SCAN_BATCH_SIZE = 32;
const FD_SCAN_BATCH_SIZE = 64;
const SOCKET_INODE_PATTERN = /^socket:\[(\d+)\]$/;
const WINDOWS_PROCESS_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';

interface SessionDevServerScanInput {
  cwd: string;
  sessionPid: number | null;
  ptyOutput: string;
  excludedPorts: readonly number[];
  logger: Pick<Console, 'warn'>;
  now?: () => number;
}

interface LinuxScanContext {
  sessionRoots: readonly string[];
  sessionPid: number | null;
  excludedPids: readonly number[];
  ptyPorts: readonly number[];
  excludedPorts: readonly number[];
  deadlineMs: number;
  now: () => number;
}

function excludedPidsFor(sessionPid: number | null): number[] {
  if (sessionPid === null || sessionPid <= 1 || sessionPid === process.pid) return [process.pid];
  return [process.pid, sessionPid];
}

async function resolveSessionRoots(cwd: string): Promise<string[]> {
  if (cwd.trim() === '') return [];
  const resolved = path.resolve(cwd);
  const canonical = await realpath(resolved).catch(() => resolved);
  return [...new Set([resolved, canonical])].filter((root) => !isFilesystemRoot(root));
}

async function collectLinuxDescendants(sessionPid: number | null, deadlineMs: number, now: () => number): Promise<Set<number>> {
  const descendants = new Set<number>();
  if (sessionPid === null || sessionPid <= 1 || sessionPid === process.pid) return descendants;
  const queue = [sessionPid];
  for (let cursor = 0; cursor < queue.length && descendants.size < MAX_DESCENDANT_PIDS; cursor += 1) {
    if (now() >= deadlineMs) break;
    for (const childPid of await listChildProcessIds(queue[cursor] as number)) {
      if (childPid <= 1 || childPid === process.pid || childPid === sessionPid || descendants.has(childPid)) continue;
      if (descendants.size >= MAX_DESCENDANT_PIDS) break;
      descendants.add(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

async function readLinuxProcessCwd(pid: number, usableRoots: readonly string[]): Promise<{ cwd: string; isInside: boolean } | null> {
  const rawCwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
  if (rawCwd === null) return null;
  if (usableRoots.length > 0 && isCwdInsideSessionRoots(rawCwd, usableRoots, false)) {
    return { cwd: rawCwd, isInside: true };
  }
  const canonicalCwd = await realpath(rawCwd).catch(() => rawCwd);
  const isInside = usableRoots.length > 0 && isCwdInsideSessionRoots(canonicalCwd, usableRoots, false);
  return { cwd: canonicalCwd, isInside };
}

function numericallySortedFdNames(fdNames: readonly string[]): string[] {
  return [...fdNames]
    .filter((fdName) => /^\d+$/.test(fdName))
    .sort((leftFd, rightFd) => Number(leftFd) - Number(rightFd))
    .slice(0, MAX_FDS_PER_PID);
}

async function scanLinuxPidInodes(
  pid: number,
  wantedInodes: ReadonlySet<string>,
  resolvedPidByInode: Map<string, number>,
  deadlineMs: number,
  now: () => number,
): Promise<void> {
  if (wantedInodes.size === 0 || now() >= deadlineMs) return;
  const fdNames = await readdir(`/proc/${pid}/fd`).catch(() => null);
  if (fdNames === null) return;
  const boundedFds = numericallySortedFdNames(fdNames);
  for (let start = 0; start < boundedFds.length; start += FD_SCAN_BATCH_SIZE) {
    if (now() >= deadlineMs) return;
    const batch = boundedFds.slice(start, start + FD_SCAN_BATCH_SIZE);
    const targets = await Promise.all(batch.map((fdName) => readlink(`/proc/${pid}/fd/${fdName}`).catch(() => '')));
    for (const target of targets) {
      const match = SOCKET_INODE_PATTERN.exec(target);
      if (match === null) continue;
      const inode = match[1] as string;
      if (!wantedInodes.has(inode) || resolvedPidByInode.has(inode)) continue;
      resolvedPidByInode.set(inode, pid);
    }
  }
}

async function scanLinuxPidBatchInodes(
  pids: readonly number[],
  wantedInodes: Set<string>,
  resolvedPidByInode: Map<string, number>,
  deadlineMs: number,
  now: () => number,
): Promise<void> {
  for (let start = 0; start < pids.length; start += PID_SCAN_BATCH_SIZE) {
    if (wantedInodes.size === 0 || now() >= deadlineMs) return;
    const batch = pids.slice(start, start + PID_SCAN_BATCH_SIZE);
    await Promise.all(batch.map((pid) => scanLinuxPidInodes(pid, wantedInodes, resolvedPidByInode, deadlineMs, now)));
    for (const inode of [...wantedInodes]) {
      if (resolvedPidByInode.has(inode)) wantedInodes.delete(inode);
    }
  }
}

async function readLinuxTcpListeners(excludedPorts: readonly number[]): Promise<ProcNetListener[]> {
  const [tcp4Text, tcp6Text] = await Promise.all([
    readFile('/proc/net/tcp', 'utf8').catch(() => ''),
    readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
  ]);
  const isLittleEndian = os.endianness() === 'LE';
  const excludedSet = new Set(excludedPorts);
  return [
    ...parseProcNetTcp(tcp4Text, { isIpv6: false, isLittleEndian }),
    ...parseProcNetTcp(tcp6Text, { isIpv6: true, isLittleEndian }),
  ].filter((listener) => !excludedSet.has(listener.port));
}

async function classifyLinuxPids(
  hostPids: readonly number[],
  descendantPids: ReadonlySet<number>,
  sessionRoots: readonly string[],
  deadlineMs: number,
  now: () => number,
): Promise<{ matchingCwdByPid: Map<number, string | null>; outsideCwdByPid: Map<number, string> }> {
  const matchingCwdByPid = new Map<number, string | null>();
  const outsideCwdByPid = new Map<number, string>();
  for (const descendantPid of descendantPids) matchingCwdByPid.set(descendantPid, null);
  for (let start = 0; start < hostPids.length; start += PID_SCAN_BATCH_SIZE) {
    if (now() >= deadlineMs) break;
    const batch = hostPids.slice(start, start + PID_SCAN_BATCH_SIZE);
    const cwdEntries = await Promise.all(batch.map(async (pid) => [pid, await readLinuxProcessCwd(pid, sessionRoots)] as const));
    for (const [pid, cwdMatch] of cwdEntries) {
      if (cwdMatch === null) continue;
      if (descendantPids.has(pid) || cwdMatch.isInside) {
        matchingCwdByPid.set(pid, cwdMatch.cwd);
        continue;
      }
      outsideCwdByPid.set(pid, cwdMatch.cwd);
    }
  }
  return { matchingCwdByPid, outsideCwdByPid };
}

async function scanLinuxListeners({ sessionRoots, sessionPid, excludedPids, ptyPorts, excludedPorts, deadlineMs, now }: LinuxScanContext): Promise<AttributedListeningSocket[]> {
  const tcpListeners = await readLinuxTcpListeners(excludedPorts);
  if (tcpListeners.length === 0) return [];
  if (sessionRoots.length === 0 && sessionPid === null && ptyPorts.length === 0) return [];

  const excludedPidSet = new Set(excludedPids);
  const needsHostCwdScan = sessionRoots.length > 0;
  const [descendantPids, procEntries] = await Promise.all([
    collectLinuxDescendants(sessionPid, deadlineMs, now),
    needsHostCwdScan ? readdir('/proc').catch(() => [] as string[]) : Promise.resolve([] as string[]),
  ]);
  const hostPids = procEntries
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => pid > 0 && !excludedPidSet.has(pid))
    .slice(0, MAX_SCANNED_PIDS);

  const { matchingCwdByPid, outsideCwdByPid } = await classifyLinuxPids(hostPids, descendantPids, sessionRoots, deadlineMs, now);
  const resolvedPidByInode = new Map<string, number>();
  const allListeningInodes = new Set(tcpListeners.map((listener) => listener.inode));
  await scanLinuxPidBatchInodes(excludedPids, allListeningInodes, resolvedPidByInode, deadlineMs, now);
  await scanLinuxPidBatchInodes([...matchingCwdByPid.keys()], allListeningInodes, resolvedPidByInode, deadlineMs, now);

  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  return tcpListeners.map(({ port, inode, uid }) => {
    const pid = resolvedPidByInode.get(inode) ?? null;
    const isDescendantOfSession = pid !== null && descendantPids.has(pid);
    const cwd = pid === null ? null : (matchingCwdByPid.get(pid) ?? outsideCwdByPid.get(pid) ?? null);
    const isOpaqueForeignListener = pid === null && myUid !== null && uid !== myUid;
    return { port, pid, cwd, commandLine: null, isDescendantOfSession, isOpaqueForeignListener };
  });
}

async function execOutputAllowingExitOne(command: string, args: string[], logger: Pick<Console, 'warn'>): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: SCAN_TIMEOUT_MS,
      maxBuffer: SCAN_MAX_BUFFER_BYTES,
    });
    return stdout;
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown };
    if (failure.code === 1 && typeof failure.stdout === 'string') return failure.stdout;
    logger.warn(`[dev-server] ${command} failed: ${errorMessage(error)}`);
    return '';
  }
}

async function scanDarwinListeners(sessionPid: number | null, excludedPids: readonly number[], excludedPorts: readonly number[], logger: Pick<Console, 'warn'>): Promise<AttributedListeningSocket[]> {
  const lsofOutput = await execOutputAllowingExitOne('lsof', ['-b', '-w', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], logger);
  const excludedPortSet = new Set(excludedPorts);
  const excludedPidSet = new Set(excludedPids);
  const listeners = parseLsofListeners(lsofOutput).filter((listener) => !excludedPortSet.has(listener.port) && (listener.pid === null || !excludedPidSet.has(listener.pid)));
  if (listeners.length === 0) return [];

  const listeningPids = [...new Set(listeners.map((listener) => listener.pid).filter((pid): pid is number => pid !== null))].slice(0, MAX_LISTENING_PIDS);
  const [cwdOutput, psOutput] = await Promise.all([
    listeningPids.length === 0
      ? Promise.resolve('')
      : execOutputAllowingExitOne('lsof', ['-b', '-w', '-a', '-d', 'cwd', '-p', listeningPids.join(','), '-Fpn'], logger),
    sessionPid === null
      ? Promise.resolve('')
      : execOutputAllowingExitOne('ps', ['-ax', '-o', 'pid=,ppid='], logger),
  ]);

  const rawCwdByPid = parseCwdTable(cwdOutput);
  const resolvedCwdEntries = await Promise.all([...rawCwdByPid.entries()].map(async ([pid, rawCwd]) => [pid, await realpath(rawCwd).catch(() => rawCwd)] as const));
  const cwdByPid = new Map<number, string>(resolvedCwdEntries);
  const parentByPid = new Map(parseProcessTable(psOutput).map((row) => [row.pid, row.ppid]));

  return listeners.map(({ port, pid }) => {
    const cwd = pid === null ? null : (cwdByPid.get(pid) ?? null);
    return {
      port,
      pid,
      cwd,
      commandLine: null,
      isDescendantOfSession: pid !== null && sessionPid !== null && isDescendantPid(pid, sessionPid, parentByPid, excludedPids),
      isOpaqueForeignListener: cwd !== null && isFilesystemRoot(cwd),
    };
  });
}

async function scanWindowsListeners(sessionPid: number | null, excludedPids: readonly number[], excludedPorts: readonly number[], logger: Pick<Console, 'warn'>): Promise<AttributedListeningSocket[]> {
  const netstatOutput = await execOutputAllowingExitOne('netstat.exe', ['-ano'], logger);
  const excludedPortSet = new Set(excludedPorts);
  const excludedPidSet = new Set(excludedPids);
  const listeners = parseWindowsNetstatListeners(netstatOutput).filter((listener) => !excludedPortSet.has(listener.port) && (listener.pid === null || !excludedPidSet.has(listener.pid)));
  if (listeners.length === 0) return [];

  const processJson = await execOutputAllowingExitOne(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_QUERY],
    logger,
  );
  const processRows = parseWindowsProcessRows(processJson);
  const hasProcessRows = processRows.length > 0;
  const parentByPid = new Map(processRows.map((row) => [row.pid, row.ppid]));
  const commandLineByPid = new Map(processRows.map((row) => [row.pid, row.commandLine]));

  return listeners.map(({ port, pid }) => {
    const commandLine = pid === null ? null : (commandLineByPid.get(pid) ?? null);
    return {
      port,
      pid,
      cwd: null,
      commandLine,
      isDescendantOfSession: pid !== null && sessionPid !== null && isDescendantPid(pid, sessionPid, parentByPid, excludedPids),
      isOpaqueForeignListener: hasProcessRows && pid !== null && commandLineByPid.has(pid) && commandLine === '',
    };
  });
}

async function discoverSessionDevServerPorts({
  cwd,
  sessionPid,
  ptyOutput,
  excludedPorts,
  logger,
  now = clock.nowMs,
}: SessionDevServerScanInput): Promise<number[]> {
  const sessionRoots = await resolveSessionRoots(cwd);
  const ptyPorts = extractPtyLoopbackPorts(ptyOutput.slice(-MAX_PTY_SCAN_CHARS));
  const excludedPids = excludedPidsFor(sessionPid);
  const deadlineMs = now() + SCAN_TIMEOUT_MS;
  let listeners: AttributedListeningSocket[] = [];
  if (process.platform === 'linux') {
    listeners = await scanLinuxListeners({ sessionRoots, sessionPid, excludedPids, ptyPorts, excludedPorts, deadlineMs, now });
  }
  if (process.platform === 'darwin') {
    listeners = await scanDarwinListeners(sessionPid, excludedPids, excludedPorts, logger);
  }
  if (process.platform === 'win32') {
    listeners = await scanWindowsListeners(sessionPid, excludedPids, excludedPorts, logger);
  }
  return selectSessionCandidatePorts({
    listeners,
    ptyPorts,
    sessionRoots,
    excludedPorts,
    excludedPids,
    isWindows: process.platform === 'win32',
  });
}

interface DiscoverableSession {
  effectiveCwd(): string;
  readonly pid: number | null;
  getOutputOffset(): number;
  getBufferSince(offset: number): { data: string };
}

function createSessionPortDiscoverer({
  findSession,
  glimmervoidPorts,
  logger,
}: {
  findSession: (sessionId: string) => DiscoverableSession | null;
  glimmervoidPorts: () => readonly number[];
  logger: Pick<Console, 'warn'>;
}): (caller: { id: string; cwd: string }) => Promise<number[]> {
  return ({ id, cwd }) => {
    const session = findSession(id);
    const ptyOutput = session ? session.getBufferSince(Math.max(0, session.getOutputOffset() - MAX_PTY_SCAN_CHARS)).data : '';
    return discoverSessionDevServerPorts({
      cwd: session?.effectiveCwd() ?? cwd,
      sessionPid: session?.pid ?? null,
      ptyOutput,
      excludedPorts: glimmervoidPorts(),
      logger,
    });
  };
}

export { createSessionPortDiscoverer, discoverSessionDevServerPorts };
export type { DiscoverableSession };
