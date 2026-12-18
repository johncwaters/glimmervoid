import fs from 'node:fs/promises';
import path from 'node:path';

import { execFileAsync } from '../child-process-safe.ts';
import { isOwnedSweepRoot, parseCwdTable, parseProcessTable, protectedProcessIds, selectLaneProcessIds } from './core/lane-reaper-core.ts';
import type { ProcessRow } from './core/lane-reaper-core.ts';
import { firstLine } from './ephemeral-session.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import { removeFolderTree } from '../trash-folder.ts';

const PROCESS_LIST_TIMEOUT_MS = 5000;
const TERMINATION_GRACE_MS = 2000;
const EXIT_POLL_MS = 100;

interface LaneReapOptions {
  ownedDirectories: readonly string[];
  ownedRoots: readonly string[];
  log?: Pick<Console, 'warn'>;
}

interface LaneRepoCache {
  listRepos(): Promise<string[]>;
  ensureRepo(repo: string): Promise<string | null>;
  fetchPr(repo: string, number: number, baseRef: string): Promise<{ ok: boolean; headSha: string | null; err: string }>;
  hydrateRange(repo: string, number: number, headSha: string): Promise<{ ok: boolean; err: string }>;
}

interface LaneGitWorkspace {
  pruneWorktrees(args: { projectPath: string }): Promise<{ ok: boolean; err?: string }>;
  forgetRemovedPath?(worktreePath: string): Promise<void>;
}

async function resolvedPath(directory: string): Promise<string> {
  return fs.realpath(directory).catch(() => path.resolve(directory));
}

async function listLaneProcesses(): Promise<ProcessRow[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  const { stdout } = await execFileAsync('ps', ['-ax', '-ww', '-o', 'pid=,ppid=,args='], {
    encoding: 'utf8', timeout: PROCESS_LIST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  });
  const rows = parseProcessTable(stdout);
  if (process.platform === 'linux') {
    return Promise.all(rows.map(async (row) => ({
      ...row,
      cwd: await fs.readlink(`/proc/${row.pid}/cwd`).then((cwd) => path.resolve(cwd)).catch(() => null),
    })));
  }
  const { stdout: cwdOutput } = await execFileAsync('lsof', ['-a', '-d', 'cwd', '-Fpn'], {
    encoding: 'utf8', timeout: PROCESS_LIST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  });
  const cwdByPid = parseCwdTable(cwdOutput);
  return Promise.all(rows.map(async (row) => ({
    ...row,
    cwd: await fs.realpath(cwdByPid.get(row.pid) ?? '').catch(() => null),
  })));
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isMissingProcess(error)) return false;
    return true;
  }
}

function sendSignal(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (isMissingProcess(error)) return true;
    return false;
  }
}

async function waitForProcessesToExit(pids: readonly number[]): Promise<number[]> {
  const deadline = clock.nowMs() + TERMINATION_GRACE_MS;
  let survivors = pids.filter(isProcessAlive);
  while (survivors.length > 0 && clock.nowMs() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, EXIT_POLL_MS));
    survivors = survivors.filter(isProcessAlive);
  }
  return survivors;
}

async function containedOwnedDirectories(
  { ownedDirectories, ownedRoots }: Pick<LaneReapOptions, 'ownedDirectories' | 'ownedRoots'>,
  log: Pick<Console, 'warn'>,
): Promise<string[]> {
  const resolvedRoots = await Promise.all(ownedRoots.map(resolvedPath));
  const containedDirectories = await Promise.all(ownedDirectories.map(async (directory) => {
    const realDirectory = await resolvedPath(directory);
    if (isOwnedSweepRoot(realDirectory, resolvedRoots)) return [...new Set([path.resolve(directory), realDirectory])];
    log.warn(`[lane] skipped reaping ${realDirectory}: it resolves outside the lane roots`);
    return [];
  }));
  return containedDirectories.flat();
}

async function reapLaneProcesses({ ownedDirectories, ownedRoots, log = console }: LaneReapOptions): Promise<void> {
  if ((process.platform !== 'darwin' && process.platform !== 'linux') || ownedDirectories.length === 0) return;
  try {
    const [rows, resolvedDirectories] = await Promise.all([
      listLaneProcesses(),
      containedOwnedDirectories({ ownedDirectories, ownedRoots }, log),
    ]);
    const protectedPids = protectedProcessIds(rows, process.pid);
    const pids = selectLaneProcessIds(rows, resolvedDirectories, protectedPids);
    if (pids.length === 0) return;
    let failedSignals = 0;
    for (const pid of pids) if (!sendSignal(pid, 'SIGTERM')) failedSignals += 1;
    const survivors = await waitForProcessesToExit(pids);
    for (const pid of survivors) if (!sendSignal(pid, 'SIGKILL')) failedSignals += 1;
    log.warn(`[lane] reaped ${pids.length} lane processes${failedSignals > 0 ? `; ${failedSignals} signals failed` : ''}`);
  } catch (error) {
    log.warn(`[lane] process reap failed: ${errorMessage(error)}`);
  }
}

async function sweepLeftoverCheckouts({ workRoot, repoCache, gitWorkspace, reapProcesses = reapLaneProcesses, log }: {
  workRoot: string;
  repoCache: Pick<LaneRepoCache, 'listRepos'>;
  gitWorkspace: Pick<LaneGitWorkspace, 'pruneWorktrees' | 'forgetRemovedPath'>;
  reapProcesses?: (options: Required<LaneReapOptions>) => Promise<void>;
  log: Pick<Console, 'warn'>;
}): Promise<void> {
  await reapProcesses({ ownedDirectories: [workRoot], ownedRoots: [workRoot], log }).catch((error: unknown) => log.warn(`[lane] process reap failed: ${errorMessage(error)}`));
  const leftoverNames = await fs.readdir(workRoot).catch(() => []);
  for (const leftoverName of leftoverNames) {
    const directory = path.join(workRoot, leftoverName);
    await removeFolderTree(directory).catch((error: unknown) => log.warn(`[lane] could not delete ${directory}: ${errorMessage(error)}`));
    await gitWorkspace.forgetRemovedPath?.(directory);
  }
  const cachedClones = await repoCache.listRepos()
    .catch((error: unknown) => { log.warn(`[lane] could not list cached clones: ${errorMessage(error)}`); return []; });
  for (const projectPath of cachedClones) {
    const pruned = await gitWorkspace.pruneWorktrees({ projectPath }).catch((error: unknown) => ({ ok: false, err: errorMessage(error) }));
    if (!pruned.ok) log.warn(`[lane] worktree prune failed in ${projectPath}: ${firstLine(pruned.err ?? '')}`);
  }
}

export { sweepLeftoverCheckouts };
export type { LaneGitWorkspace, LaneReapOptions, LaneRepoCache };
