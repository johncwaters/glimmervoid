import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { errorMessage } from '../../shared/text.ts';
import { GIT_CONFIG_LISTING_ARGS, buildHardenedGitInvocation } from './core/git-invocation-core.ts';
import {
  findUnsafeRepoTransportConfig,
  isExcludedWipPath,
  isSafeOriginUrl,
  isSingleParentMatch,
  isValidSyncSha,
  parseDiffNameListZ,
  rawDiffHasGitlink,
  repoTransportNeutralizationArgs,
} from './core/worktree-sync-core.ts';
import { runGit } from './git-exec.ts';
import type { CommandResult } from './git-exec.ts';

export const GIT_OUTPUT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const SAFE_NETWORK_PROTOCOLS = 'https:ssh:file';

export interface HardenedGitRunner {
  readonly unsafeTransportReason: string | null;
  run(args: string[], options?: { cwd?: string; extraEnv?: Record<string, string>; allowProtocol?: string; input?: string; trim?: boolean; maxBuffer?: number }): Promise<CommandResult>;
}

export async function removeTempPath(targetPath: string, logger: Pick<Console, 'warn'>): Promise<void> {
  try {
    await fsp.rm(targetPath, { recursive: true, force: true });
  } catch (cleanupError) {
    logger.warn(`[worktree-sync] could not remove temp path ${targetPath}: ${errorMessage(cleanupError)}`);
  }
}

export async function createHardenedGitRunner(cwd: string, timeoutMs: number): Promise<{ ok: true; runner: HardenedGitRunner } | { ok: false; reason: string }> {
  const probe = buildHardenedGitInvocation([...GIT_CONFIG_LISTING_ARGS], {
    baseEnv: process.env, transportSourceEnv: process.env, platform: process.platform, devNullPath: os.devNull, configListing: '',
  });
  const listing = await runGit(probe.args, { cwd, timeoutMs, replaceEnv: { ...probe.env, GIT_ALLOW_PROTOCOL: '' }, trim: false, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
  if (!listing.ok) return { ok: false, reason: 'could not enumerate git config safely' };
  const configListing = listing.out;
  const neutralizationArgs = repoTransportNeutralizationArgs(configListing);
  const unsafeTransportReason = findUnsafeRepoTransportConfig(configListing);
  return {
    ok: true,
    runner: {
      unsafeTransportReason,
      run: (args, options = {}) => {
        const hardened = buildHardenedGitInvocation([...neutralizationArgs, ...args], {
          baseEnv: process.env, transportSourceEnv: process.env, platform: process.platform, devNullPath: os.devNull, configListing,
        });
        const replaceEnv = { ...hardened.env, ...(options.extraEnv ?? {}), GIT_ALLOW_PROTOCOL: options.allowProtocol ?? '' };
        return runGit(hardened.args, {
          cwd: options.cwd ?? cwd, timeoutMs, replaceEnv,
          ...(options.input === undefined ? {} : { input: options.input }),
          ...(options.trim === undefined ? {} : { trim: options.trim }),
          ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
        });
      },
    },
  };
}

export async function checkCommitRangeSafe(
  gitRunner: HardenedGitRunner,
  { rangeArgs = [], stdinRevs, quarantineDir }: { rangeArgs?: readonly string[]; stdinRevs?: string; quarantineDir?: string },
): Promise<string | null> {
  const gitDirArgs = quarantineDir === undefined ? [] : [`--git-dir=${quarantineDir}`];
  const revArgs = stdinRevs === undefined ? [...rangeArgs] : ['--stdin'];
  const runOptions = { cwd: quarantineDir, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES, ...(stdinRevs === undefined ? {} : { input: stdinRevs }) };
  const rawLog = await gitRunner.run([...gitDirArgs, 'log', '-m', '--root', '--format=', '--raw', '--no-renames', ...revArgs], runOptions);
  if (!rawLog.ok) return 'could not inspect commit range for gitlinks';
  if (rawDiffHasGitlink(rawLog.out)) return 'unpushed commits contain a nested git repository (gitlink)';
  const nameLog = await gitRunner.run([...gitDirArgs, 'log', '-m', '--root', '--format=', '--name-only', '-z', '--no-renames', ...revArgs], { ...runOptions, trim: false });
  if (!nameLog.ok) return 'could not inspect commit range file names';
  const forbiddenPath = parseDiffNameListZ(nameLog.out).find((relativePath) => isExcludedWipPath(relativePath));
  return forbiddenPath === undefined ? null : `unpushed commits include forbidden path "${forbiddenPath}"`;
}

async function verifyDirtyCommitSafe(gitRunner: HardenedGitRunner, parentHeadSha: string, dirtySnapshotSha: string, quarantineDir: string): Promise<string | null> {
  const gitDirArg = `--git-dir=${quarantineDir}`;
  const parentsResult = await gitRunner.run([gitDirArg, 'rev-list', '--parents', '-n', '1', dirtySnapshotSha], { cwd: quarantineDir });
  if (!parentsResult.ok || !isSingleParentMatch(parentsResult.out, dirtySnapshotSha, parentHeadSha)) {
    return 'dirty snapshot must have exactly one parent matching parent HEAD';
  }
  const rawDiff = await gitRunner.run([gitDirArg, 'diff-tree', '--no-commit-id', '-r', '--raw', parentHeadSha, dirtySnapshotSha], { cwd: quarantineDir, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
  if (!rawDiff.ok) return 'could not inspect dirty snapshot diff';
  if (rawDiffHasGitlink(rawDiff.out)) return 'dirty snapshot contains a forbidden gitlink';
  const changedNames = await gitRunner.run([gitDirArg, 'diff-tree', '--no-commit-id', '-r', '--name-only', '-z', parentHeadSha, dirtySnapshotSha], { cwd: quarantineDir, trim: false, maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES });
  if (!changedNames.ok) return 'could not list dirty snapshot files';
  const forbiddenPath = parseDiffNameListZ(changedNames.out).find((relativePath) => isExcludedWipPath(relativePath));
  return forbiddenPath === undefined ? null : `dirty snapshot includes forbidden path "${forbiddenPath}"`;
}

async function configureQuarantinePartialClone(
  gitRunner: HardenedGitRunner,
  worktreeCwd: string,
  quarantineDir: string,
): Promise<{ ok: true; isPartialClone: boolean } | { ok: false; reason: string }> {
  const promisor = await gitRunner.run(['config', '--bool', '--get', 'remote.origin.promisor'], { cwd: worktreeCwd });
  if (!promisor.ok || promisor.out !== 'true') return { ok: true, isPartialClone: false };
  if (gitRunner.unsafeTransportReason !== null) return { ok: false, reason: gitRunner.unsafeTransportReason };
  const originUrl = await gitRunner.run(['config', '--get', 'remote.origin.url'], { cwd: worktreeCwd });
  if (!originUrl.ok || !isSafeOriginUrl(originUrl.out)) return { ok: false, reason: 'remote.origin.url is missing or unsafe for partial clone sync' };
  const filter = await gitRunner.run(['config', '--get', 'remote.origin.partialclonefilter'], { cwd: worktreeCwd });
  const gitDirArg = `--git-dir=${quarantineDir}`;
  await gitRunner.run([gitDirArg, 'config', 'core.repositoryformatversion', '1'], { cwd: quarantineDir });
  await gitRunner.run([gitDirArg, 'config', 'extensions.partialclone', 'origin'], { cwd: quarantineDir });
  await gitRunner.run([gitDirArg, 'config', 'remote.origin.promisor', 'true'], { cwd: quarantineDir });
  await gitRunner.run([gitDirArg, 'config', 'remote.origin.url', originUrl.out], { cwd: quarantineDir });
  if (filter.ok && filter.out.length > 0) {
    await gitRunner.run([gitDirArg, 'config', 'remote.origin.partialclonefilter', filter.out], { cwd: quarantineDir });
  }
  return { ok: true, isPartialClone: true };
}

async function readTrustedOriginCommits(gitRunner: HardenedGitRunner, worktreeCwd: string): Promise<string[]> {
  const listed = await gitRunner.run(['for-each-ref', '--format=%(objecttype) %(objectname)', 'refs/remotes/origin'], { cwd: worktreeCwd });
  if (!listed.ok || !listed.out) return [];
  const commits: string[] = [];
  for (const line of listed.out.split('\n')) {
    const [objectType, sha] = line.split(' ');
    if (objectType === 'commit' && sha !== undefined && isValidSyncSha(sha)) commits.push(sha);
  }
  return commits;
}

async function fetchIntoQuarantine(
  gitRunner: HardenedGitRunner,
  { quarantineDir, worktreeCwd, bundlePath, refspecs, isPartialClone }: {
    quarantineDir: string; worktreeCwd: string; bundlePath: string; refspecs: readonly string[]; isPartialClone: boolean;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const gitDirArg = `--git-dir=${quarantineDir}`;
  const bundleAllowProtocol = isPartialClone ? SAFE_NETWORK_PROTOCOLS : 'file';
  const fetchBundle = () => gitRunner.run(
    [gitDirArg, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--upload-pack=git-upload-pack', bundlePath, ...refspecs],
    { cwd: quarantineDir, allowProtocol: bundleAllowProtocol },
  );
  if ((await fetchBundle()).ok) return { ok: true };
  if (gitRunner.unsafeTransportReason !== null) return { ok: false, reason: gitRunner.unsafeTransportReason };
  await gitRunner.run(
    ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--upload-pack=git-upload-pack', 'origin'],
    { cwd: worktreeCwd, allowProtocol: SAFE_NETWORK_PROTOCOLS },
  );
  return (await fetchBundle()).ok ? { ok: true } : { ok: false, reason: 'could not fetch WIP bundle into quarantine repository' };
}

async function screenQuarantinedCommits(
  gitRunner: HardenedGitRunner,
  { quarantineDir, worktreeCwd, initialHeadSha, parentHeadSha, dirtySnapshotSha }: {
    quarantineDir: string; worktreeCwd: string; initialHeadSha: string; parentHeadSha: string; dirtySnapshotSha: string | null;
  },
): Promise<string | null> {
  if (!(await gitRunner.run([`--git-dir=${quarantineDir}`, 'cat-file', '-e', `${parentHeadSha}^{commit}`], { cwd: quarantineDir })).ok) {
    return 'parent HEAD commit missing from fetched bundle';
  }
  if (parentHeadSha !== initialHeadSha) {
    const originCommits = await readTrustedOriginCommits(gitRunner, worktreeCwd);
    const exclusions = new Set<string>([initialHeadSha, ...originCommits]);
    const stdinRevs = `${parentHeadSha}\n${[...exclusions].map((sha) => `^${sha}`).join('\n')}\n`;
    const headSafety = await checkCommitRangeSafe(gitRunner, { stdinRevs, quarantineDir });
    if (headSafety !== null) return headSafety;
  }
  if (dirtySnapshotSha === null) return null;
  return verifyDirtyCommitSafe(gitRunner, parentHeadSha, dirtySnapshotSha, quarantineDir);
}

async function initQuarantineRepo(gitRunner: HardenedGitRunner, worktreeCwd: string, commonDir: string, quarantineDir: string): Promise<boolean> {
  const formatResult = await gitRunner.run(['rev-parse', '--show-object-format'], { cwd: worktreeCwd });
  const objectFormat = formatResult.ok && (formatResult.out === 'sha1' || formatResult.out === 'sha256') ? formatResult.out : 'sha1';
  if (!(await gitRunner.run(['init', '--bare', '--quiet', `--object-format=${objectFormat}`, quarantineDir], { cwd: quarantineDir })).ok) return false;
  await fsp.mkdir(path.join(quarantineDir, 'objects', 'info'), { recursive: true });
  await fsp.writeFile(path.join(quarantineDir, 'objects', 'info', 'alternates'), `${path.join(commonDir, 'objects')}\n`, 'utf8');
  return true;
}

export async function verifyAndTransferBundle(
  gitRunner: HardenedGitRunner,
  options: { worktreeCwd: string; initialHeadSha: string; bundlePath: string; refspecs: readonly string[]; parentHeadSha: string; dirtySnapshotSha: string | null; logger: Pick<Console, 'warn'> },
): Promise<{ ok: true; isPartialClone: boolean } | { ok: false; reason: string }> {
  const commonDirResult = await gitRunner.run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonDirResult.ok || !commonDirResult.out) return { ok: false, reason: 'could not locate remote git common dir' };
  const quarantineDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wip-quarantine-'));
  try {
    if (!(await initQuarantineRepo(gitRunner, options.worktreeCwd, commonDirResult.out, quarantineDir))) {
      return { ok: false, reason: 'could not initialize quarantine repository' };
    }
    const partial = await configureQuarantinePartialClone(gitRunner, options.worktreeCwd, quarantineDir);
    if (!partial.ok) return partial;
    const fetched = await fetchIntoQuarantine(gitRunner, { quarantineDir, worktreeCwd: options.worktreeCwd, bundlePath: options.bundlePath, refspecs: options.refspecs, isPartialClone: partial.isPartialClone });
    if (!fetched.ok) return fetched;
    const screenError = await screenQuarantinedCommits(gitRunner, { quarantineDir, worktreeCwd: options.worktreeCwd, initialHeadSha: options.initialHeadSha, parentHeadSha: options.parentHeadSha, dirtySnapshotSha: options.dirtySnapshotSha });
    if (screenError !== null) return { ok: false, reason: screenError };
    const transfer = await gitRunner.run(
      ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--upload-pack=git-upload-pack', quarantineDir, ...options.refspecs],
      { cwd: options.worktreeCwd, allowProtocol: partial.isPartialClone ? SAFE_NETWORK_PROTOCOLS : 'file' },
    );
    if (!transfer.ok) return { ok: false, reason: 'could not import verified WIP bundle into remote worktree' };
    return { ok: true, isPartialClone: partial.isPartialClone };
  } finally {
    await removeTempPath(quarantineDir, options.logger);
  }
}
