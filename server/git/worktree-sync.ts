import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import { WIP_BUNDLE_MAX_BYTES } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { hydratedHeadConfigKey } from '../core/integration-branch-core.ts';
import {
  WIP_SYNC_MAX_DIRTY_PATHS,
  hasBundleHeaderTerminator,
  hasValidGitBundleHeader,
  isExcludedWipPath,
  isValidSyncSha,
  parseBundleAdvertisedRefs,
  parseDiffNameListZ,
  parsePorcelainStatusZ,
  rawDiffHasGitlink,
  wipSyncRefNames,
} from './core/worktree-sync-core.ts';
import {
  GIT_OUTPUT_MAX_BUFFER_BYTES,
  SAFE_NETWORK_PROTOCOLS,
  checkCommitRangeSafe,
  createHardenedGitRunner,
  removeTempPath,
  verifyAndTransferBundle,
} from './worktree-sync-quarantine.ts';
import type { HardenedGitRunner } from './worktree-sync-quarantine.ts';

const DEFAULT_SYNC_TIMEOUT_MS = 20_000;
const BUNDLE_HEADER_CHUNK_BYTES = 64 * 1024;
const CONFIG_LOCK_RETRIES = 4;
const WIP_COMMIT_IDENTITY_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'glimmervoid',
  GIT_AUTHOR_EMAIL: 'wip@glimmervoid.local',
  GIT_COMMITTER_NAME: 'glimmervoid',
  GIT_COMMITTER_EMAIL: 'wip@glimmervoid.local',
};

const configWriteQueueByRepo = new Map<string, Promise<unknown>>();

interface CapturedWipBundle {
  bundlePath: string;
  sizeBytes: number;
  parentHeadSha: string;
  dirtySnapshotSha: string | null;
  unpushedCount: number;
  hasDirtyEdits: boolean;
  excludedCount: number;
  cleanup(): Promise<void>;
}

type CaptureWipOutcome =
  | { kind: 'clean'; excludedCount: number }
  | { kind: 'captured'; bundle: CapturedWipBundle }
  | { kind: 'skipped'; reason: string };

interface PendingWipHydration {
  childId: string;
  bundlePath: string;
  parentHeadSha: string;
  dirtySnapshotSha: string | null;
}

async function partitionDirtyPaths(cwd: string, pathsToSync: readonly string[]): Promise<{ pathsToAdd: string[]; pathsToRemove: string[] }> {
  const pathsToAdd: string[] = [];
  const pathsToRemove: string[] = [];
  for (const relPath of pathsToSync) {
    try {
      const stat = await fsp.lstat(path.join(cwd, relPath));
      (stat.isDirectory() ? pathsToRemove : pathsToAdd).push(relPath);
    } catch {
      pathsToRemove.push(relPath);
    }
  }
  return { pathsToAdd, pathsToRemove };
}

type DirtyCommitOutcome = { kind: 'none' } | { kind: 'commit'; sha: string } | { kind: 'skipped'; reason: string };

async function stagePartitionedPaths(
  gitRunner: HardenedGitRunner,
  scratchEnv: Record<string, string>,
  { pathsToAdd, pathsToRemove }: { pathsToAdd: readonly string[]; pathsToRemove: readonly string[] },
): Promise<boolean> {
  if (pathsToRemove.length > 0) {
    const removed = await gitRunner.run(
      ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { extraEnv: scratchEnv, input: `${pathsToRemove.join('\0')}\0` },
    );
    if (!removed.ok) return false;
  }
  if (pathsToAdd.length > 0) {
    const added = await gitRunner.run(
      ['--literal-pathspecs', 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { extraEnv: scratchEnv, input: `${pathsToAdd.join('\0')}\0` },
    );
    if (!added.ok) return false;
  }
  return true;
}

async function createDirtySnapshotCommit(gitRunner: HardenedGitRunner, cwd: string, parentHeadSha: string, pathsToSync: readonly string[], logger: Pick<Console, 'warn'>): Promise<DirtyCommitOutcome> {
  if (pathsToSync.length === 0) return { kind: 'none' };
  const headTreeResult = await gitRunner.run(['rev-parse', '--verify', `${parentHeadSha}^{tree}`]);
  if (!headTreeResult.ok || !isValidSyncSha(headTreeResult.out)) return { kind: 'skipped', reason: 'could not read parent HEAD tree' };
  const partitioned = await partitionDirtyPaths(cwd, pathsToSync);
  const scratchDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wip-index-'));
  const scratchEnv = { GIT_INDEX_FILE: path.join(scratchDir, 'index'), GIT_LITERAL_PATHSPECS: '1' };
  try {
    if (!(await gitRunner.run(['read-tree', parentHeadSha], { extraEnv: scratchEnv })).ok) return { kind: 'skipped', reason: 'could not initialize scratch index' };
    if (!(await stagePartitionedPaths(gitRunner, scratchEnv, partitioned))) return { kind: 'skipped', reason: 'could not stage local edits for sync' };
    const diffRaw = await gitRunner.run(['diff-index', '--cached', '--raw', parentHeadSha], { extraEnv: scratchEnv, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
    if (!diffRaw.ok) return { kind: 'skipped', reason: 'could not inspect staged edits' };
    if (rawDiffHasGitlink(diffRaw.out)) return { kind: 'skipped', reason: 'worktree contains a nested git repository (gitlink)' };
    const stagedNames = await gitRunner.run(['diff-index', '--cached', '--name-only', '-z', parentHeadSha], { extraEnv: scratchEnv, trim: false, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
    if (!stagedNames.ok) return { kind: 'skipped', reason: 'could not verify staged file names' };
    const leakedSecret = parseDiffNameListZ(stagedNames.out).find((relativePath) => isExcludedWipPath(relativePath));
    if (leakedSecret !== undefined) return { kind: 'skipped', reason: `staged edits included excluded path "${leakedSecret}"` };
    const treeResult = await gitRunner.run(['write-tree'], { extraEnv: scratchEnv });
    if (!treeResult.ok || !isValidSyncSha(treeResult.out)) return { kind: 'skipped', reason: 'could not write scratch tree' };
    if (treeResult.out === headTreeResult.out) return { kind: 'none' };
    const commitResult = await gitRunner.run(['commit-tree', treeResult.out, '-p', parentHeadSha, '-m', 'glimmervoid wip sync'], { extraEnv: WIP_COMMIT_IDENTITY_ENV });
    return commitResult.ok && isValidSyncSha(commitResult.out) ? { kind: 'commit', sha: commitResult.out } : { kind: 'skipped', reason: 'could not create WIP snapshot commit' };
  } finally {
    await removeTempPath(scratchDir, logger);
  }
}

interface BundleWriteInput {
  gitRunner: HardenedGitRunner;
  childId: string;
  parentHeadSha: string;
  dirtySnapshotSha: string | null;
  unpushedCount: number;
  maxBytes: number;
  logger: Pick<Console, 'warn'>;
}

type BundleWriteOutcome = { ok: true; bundlePath: string; sizeBytes: number; cleanup: () => Promise<void> } | { ok: false; reason: string };

async function writeTempBundleFile({ gitRunner, childId, parentHeadSha, dirtySnapshotSha, unpushedCount, maxBytes, logger }: BundleWriteInput): Promise<BundleWriteOutcome> {
  const { headRef, dirtyRef } = wipSyncRefNames(childId);
  const createdRefs: string[] = [];
  const bundleDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wip-bundle-'));
  const bundlePath = path.join(bundleDir, 'wip.bundle');
  const cleanup = (): Promise<void> => removeTempPath(bundleDir, logger);
  let bundleState: 'temp' | 'kept' = 'temp';
  try {
    const bundleArgs: string[] = ['bundle', 'create', '--quiet', bundlePath];
    if (unpushedCount > 0) {
      if (!(await gitRunner.run(['update-ref', headRef, parentHeadSha])).ok) return { ok: false, reason: 'could not stage HEAD ref for bundle' };
      createdRefs.push(headRef);
      bundleArgs.push(headRef);
    }
    if (dirtySnapshotSha !== null) {
      if (!(await gitRunner.run(['update-ref', dirtyRef, dirtySnapshotSha])).ok) return { ok: false, reason: 'could not stage dirty ref for bundle' };
      createdRefs.push(dirtyRef);
      bundleArgs.push(dirtyRef);
    }
    const exclusionArgs = unpushedCount > 0 ? ['--not', '--remotes=origin'] : [`^${parentHeadSha}`];
    if (!(await gitRunner.run([...bundleArgs, ...exclusionArgs])).ok) return { ok: false, reason: 'git bundle create failed' };
    const stat = await fsp.stat(bundlePath);
    if (stat.size > maxBytes) {
      return { ok: false, reason: `WIP bundle (${(stat.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB limit` };
    }
    bundleState = 'kept';
    return { ok: true, bundlePath, sizeBytes: stat.size, cleanup };
  } catch (captureError) {
    return { ok: false, reason: errorMessage(captureError) };
  } finally {
    for (const refName of createdRefs) await gitRunner.run(['update-ref', '-d', refName]);
    if (bundleState === 'temp') await cleanup();
  }
}

type InspectedWorktree = { ok: true; parentHeadSha: string; unpushedCount: number; pathsToSync: string[]; excludedCount: number } | { ok: false; reason: string };

async function inspectParentWorktree(gitRunner: HardenedGitRunner): Promise<InspectedWorktree> {
  const headResult = await gitRunner.run(['rev-parse', '--verify', 'HEAD']);
  if (!headResult.ok || !isValidSyncSha(headResult.out)) return { ok: false, reason: 'parent HEAD could not be read' };
  const unpushedResult = await gitRunner.run(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']);
  if (!unpushedResult.ok || !/^\d+$/.test(unpushedResult.out)) return { ok: false, reason: 'could not count unpushed commits against origin' };
  const unpushedCount = Number(unpushedResult.out);
  const statusResult = await gitRunner.run(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { trim: false, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
  if (!statusResult.ok) return { ok: false, reason: 'could not inspect working tree status' };
  const parsed = parsePorcelainStatusZ(statusResult.out);
  if (parsed.hasSubmoduleIndicator) return { ok: false, reason: 'worktree contains a nested git repository (gitlink)' };
  if (parsed.pathsToSync.length > WIP_SYNC_MAX_DIRTY_PATHS) return { ok: false, reason: `more than ${WIP_SYNC_MAX_DIRTY_PATHS} changed files` };
  if (unpushedCount > 0) {
    const unpushedSafety = await checkCommitRangeSafe(gitRunner, { rangeArgs: ['HEAD', '--not', '--remotes=origin'] });
    if (unpushedSafety !== null) return { ok: false, reason: unpushedSafety };
  }
  return { ok: true, parentHeadSha: headResult.out, unpushedCount, pathsToSync: parsed.pathsToSync, excludedCount: parsed.excludedPaths.length };
}

export async function captureWipBundle({
  cwd, childId, maxBytes = WIP_BUNDLE_MAX_BYTES, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS, logger = console,
}: { cwd: string; childId: string; maxBytes?: number; timeoutMs?: number; logger?: Pick<Console, 'warn'> }): Promise<CaptureWipOutcome> {
  const runnerResult = await createHardenedGitRunner(cwd, timeoutMs);
  if (!runnerResult.ok) return { kind: 'skipped', reason: runnerResult.reason };
  const gitRunner = runnerResult.runner;
  const inspected = await inspectParentWorktree(gitRunner);
  if (!inspected.ok) return { kind: 'skipped', reason: inspected.reason };
  const { parentHeadSha, unpushedCount, pathsToSync, excludedCount } = inspected;
  if (unpushedCount === 0 && pathsToSync.length === 0) return { kind: 'clean', excludedCount };

  const dirtyOutcome = await createDirtySnapshotCommit(gitRunner, cwd, parentHeadSha, pathsToSync, logger);
  if (dirtyOutcome.kind === 'skipped') return { kind: 'skipped', reason: dirtyOutcome.reason };
  const dirtySnapshotSha = dirtyOutcome.kind === 'commit' ? dirtyOutcome.sha : null;
  if (unpushedCount === 0 && dirtySnapshotSha === null) return { kind: 'clean', excludedCount };

  const written = await writeTempBundleFile({ gitRunner, childId, parentHeadSha, dirtySnapshotSha, unpushedCount, maxBytes, logger });
  if (!written.ok) return { kind: 'skipped', reason: written.reason };
  return {
    kind: 'captured',
    bundle: { bundlePath: written.bundlePath, sizeBytes: written.sizeBytes, parentHeadSha, dirtySnapshotSha, unpushedCount, hasDirtyEdits: dirtySnapshotSha !== null, excludedCount, cleanup: written.cleanup },
  };
}

async function inspectBundleHeader(bundlePath: string, maxBytes: number): Promise<{ ok: true; refs: ReadonlyMap<string, string> } | { ok: false; reason: string }> {
  let stat: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    stat = await fsp.stat(bundlePath);
  } catch {
    return { ok: false, reason: 'WIP bundle file is missing' };
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return { ok: false, reason: 'WIP bundle size is out of bounds' };
  const handle = await fsp.open(bundlePath, 'r');
  try {
    const chunks: Buffer[] = [];
    let offset = 0;
    const readCap = Math.min(stat.size, maxBytes);
    while (offset < readCap) {
      const chunk = Buffer.alloc(Math.min(BUNDLE_HEADER_CHUNK_BYTES, readCap - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      const slice = chunk.subarray(0, bytesRead);
      if (offset === 0 && !hasValidGitBundleHeader(slice)) return { ok: false, reason: 'invalid git bundle header' };
      chunks.push(slice);
      offset += bytesRead;
      const accumulated = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (hasBundleHeaderTerminator(accumulated)) return parseBundleAdvertisedRefs(accumulated);
    }
    return { ok: false, reason: 'bundle header is missing its terminating blank line' };
  } finally {
    await handle.close();
  }
}

function explicitBundleRefspecs(
  advertisedRefs: ReadonlyMap<string, string>,
  headRef: string,
  dirtyRef: string,
  parentHeadSha: string,
  dirtySnapshotSha: string | null,
): { ok: true; refspecs: string[] } | { ok: false; reason: string } {
  for (const refName of advertisedRefs.keys()) {
    const isExpectedHead = refName === headRef;
    const isExpectedDirty = dirtySnapshotSha !== null && refName === dirtyRef;
    if (!isExpectedHead && !isExpectedDirty) return { ok: false, reason: `bundle advertises unexpected ref "${refName}"` };
  }
  const refspecs: string[] = [];
  if (advertisedRefs.has(headRef)) {
    if (advertisedRefs.get(headRef) !== parentHeadSha) return { ok: false, reason: 'bundle head ref does not match parentHeadSha' };
    refspecs.push(`+${headRef}:${headRef}`);
  }
  if (dirtySnapshotSha !== null) {
    if (advertisedRefs.get(dirtyRef) !== dirtySnapshotSha) return { ok: false, reason: 'bundle dirty ref does not match dirtySnapshotSha' };
    refspecs.push(`+${dirtyRef}:${dirtyRef}`);
  }
  return refspecs.length > 0 ? { ok: true, refspecs } : { ok: false, reason: 'bundle contains no expected WIP sync refs' };
}

async function writeHydratedConfigMarker(gitRunner: HardenedGitRunner, branch: string, parentHeadSha: string): Promise<boolean> {
  const commonDirResult = await gitRunner.run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const queueKey = commonDirResult.ok && commonDirResult.out ? commonDirResult.out : branch;
  const previous = configWriteQueueByRepo.get(queueKey) ?? Promise.resolve();
  const attemptWrite = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < CONFIG_LOCK_RETRIES; attempt += 1) {
      if ((await gitRunner.run(['config', hydratedHeadConfigKey(branch), parentHeadSha])).ok) return true;
    }
    return false;
  };
  const nextPromise = previous.then(attemptWrite, attemptWrite);
  configWriteQueueByRepo.set(queueKey, nextPromise);
  try {
    return await nextPromise;
  } finally {
    if (configWriteQueueByRepo.get(queueKey) === nextPromise) configWriteQueueByRepo.delete(queueKey);
  }
}

async function applyVerifiedCommits(
  gitRunner: HardenedGitRunner,
  { initialHeadSha, parentHeadSha, dirtySnapshotSha, branch, isPartialClone }: {
    initialHeadSha: string; parentHeadSha: string; dirtySnapshotSha: string | null; branch: string | null; isPartialClone: boolean;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const checkoutProtocol = isPartialClone ? SAFE_NETWORK_PROTOCOLS : '';
  if (!(await gitRunner.run(['reset', '--hard', parentHeadSha], { allowProtocol: checkoutProtocol })).ok) {
    return { ok: false, reason: 'could not reset remote child worktree to parent HEAD' };
  }
  const rollback = async (reason: string, markerAction: 'keep' | 'unset' = 'keep'): Promise<{ ok: false; reason: string }> => {
    await gitRunner.run(['reset', '--hard', initialHeadSha], { allowProtocol: checkoutProtocol });
    if (markerAction === 'unset' && branch) await gitRunner.run(['config', '--unset', hydratedHeadConfigKey(branch)]);
    return { ok: false, reason };
  };
  if (dirtySnapshotSha !== null) {
    if (!(await gitRunner.run(['read-tree', '--reset', '-u', dirtySnapshotSha], { allowProtocol: checkoutProtocol })).ok) {
      return rollback('could not apply dirty snapshot to remote child worktree');
    }
  }
  if (branch && !(await writeHydratedConfigMarker(gitRunner, branch, parentHeadSha))) {
    return rollback('could not record hydrated base marker in git config');
  }
  if (dirtySnapshotSha !== null) {
    if (!(await gitRunner.run(['reset', '--mixed', parentHeadSha])).ok) {
      return rollback('could not unstage dirty edits in remote child worktree', 'unset');
    }
  }
  return { ok: true };
}

async function deleteAllSyncRefs(gitRunner: HardenedGitRunner, refPrefix: string): Promise<void> {
  const listed = await gitRunner.run(['for-each-ref', '--format=%(refname)', refPrefix]);
  if (!listed.ok || !listed.out) return;
  for (const refName of listed.out.split('\n').filter(Boolean)) await gitRunner.run(['update-ref', '-d', refName]);
}

async function hydrateWithRunner(
  gitRunner: HardenedGitRunner,
  options: { cwd: string; branch: string | null; bundlePath: string; refspecs: readonly string[]; parentHeadSha: string; dirtySnapshotSha: string | null; logger: Pick<Console, 'warn'> },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const initialHead = await gitRunner.run(['rev-parse', '--verify', 'HEAD']);
  if (!initialHead.ok || !isValidSyncSha(initialHead.out)) return { ok: false, reason: 'could not read remote worktree HEAD' };
  const transferred = await verifyAndTransferBundle(gitRunner, { ...options, worktreeCwd: options.cwd, initialHeadSha: initialHead.out });
  if (!transferred.ok) return transferred;
  return applyVerifiedCommits(gitRunner, {
    initialHeadSha: initialHead.out,
    parentHeadSha: options.parentHeadSha,
    dirtySnapshotSha: options.dirtySnapshotSha,
    branch: options.branch,
    isPartialClone: transferred.isPartialClone,
  });
}

export async function hydrateWorktreeFromBundle({
  cwd, branch = null, childId, bundlePath, parentHeadSha, dirtySnapshotSha, maxBytes = WIP_BUNDLE_MAX_BYTES, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS, logger = console,
}: PendingWipHydration & { cwd: string; branch?: string | null; maxBytes?: number; timeoutMs?: number; logger?: Pick<Console, 'warn'> }): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!isValidSyncSha(parentHeadSha) || (dirtySnapshotSha !== null && !isValidSyncSha(dirtySnapshotSha))) {
    await removeTempPath(bundlePath, logger);
    return { ok: false, reason: 'invalid sync commit SHA' };
  }
  const { headRef, dirtyRef, refPrefix } = wipSyncRefNames(childId);
  let gitRunner: HardenedGitRunner | null = null;
  try {
    const header = await inspectBundleHeader(bundlePath, maxBytes);
    if (!header.ok) return header;
    const plan = explicitBundleRefspecs(header.refs, headRef, dirtyRef, parentHeadSha, dirtySnapshotSha);
    if (!plan.ok) return plan;
    const runnerResult = await createHardenedGitRunner(cwd, timeoutMs);
    if (!runnerResult.ok) return { ok: false, reason: runnerResult.reason };
    gitRunner = runnerResult.runner;
    return await hydrateWithRunner(gitRunner, { cwd, branch, bundlePath, refspecs: plan.refspecs, parentHeadSha, dirtySnapshotSha, logger });
  } finally {
    if (gitRunner !== null) await deleteAllSyncRefs(gitRunner, refPrefix);
    await removeTempPath(bundlePath, logger);
  }
}

export function wrapGitWorkspaceWithHydration(
  base: GitWorkspace,
  pending: PendingWipHydration,
  { logger = console, onAttempted, onWarning }: { logger?: Pick<Console, 'warn'>; onAttempted?: () => void; onWarning?: (warning: string) => void } = {},
): GitWorkspace {
  let hydrationState: 'pending' | 'done' = 'pending';
  return {
    ...base,
    hydrateAfterSeed: async ({ label, workspace }) => {
      if (hydrationState === 'done' || label !== pending.childId || workspace.error) return null;
      hydrationState = 'done';
      onAttempted?.();
      if (!workspace.isGit) {
        const warning = `WIP sync skipped: remote checkout could not create a git worktree${workspace.reason ? ` (${workspace.reason})` : ''}`;
        logger.warn(`[worktree-sync ${pending.childId}] ${warning}`);
        onWarning?.(warning);
        return warning;
      }
      const hydrated = await hydrateWorktreeFromBundle({ ...pending, cwd: workspace.cwd, branch: workspace.branch ?? null, logger });
      if (hydrated.ok) return null;
      const warning = `WIP sync failed: ${hydrated.reason}`;
      logger.warn(`[worktree-sync ${pending.childId}] ${warning}`);
      onWarning?.(warning);
      return warning;
    },
  };
}
