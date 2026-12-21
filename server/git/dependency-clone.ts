import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { runCommand, runGit } from './git-exec.ts';
import type { CommandResult } from './git-exec.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { resolveInstallPath } from '../install-path.ts';
import {
  CLONED_CACHE_DIRS,
  cloneFlagsFor,
  coherenceSeedArgs,
  coherenceSeedVersion,
  INSTALL_TIMEOUT_MS,
  mentionsNodeModulesBeyondCoherence,
  runsCoherence,
  KNOWN_LOCKFILES,
  installEnvFrom,
  installFailureReasonOf,
  isUnreadablePnpmLockfileFailure,
  isLinkInsideCheckout,
  lastOutputLineOf,
  outputTailOf,
  LOCKFILE_BY_KIND,
  installFailureCauseOf,
  majorVersionOf,
  packageDirsFromTrackedFiles,
  planDependencyClone,
  planDependencyInstall,
  planInstallScriptCopies,
  rebuildArgsFor,
  skipDependencyClone,
  stagingPathFor,
} from './core/dependency-clone-core.ts';
import type {
  DependencyClonePlan,
  DependencyCloneSkip,
  DependencyInstallFailureReport,
  DependencyInstallOutcome,
  DependencyLock,
  InstallFailureKind,
  InstallResult,
  LockKind,
  NestedPackageDir,
  PackageDirFacts,
  PlannedInstall,
} from './core/dependency-clone-core.ts';

const CLONE_TIMEOUT_MS = 10 * 60_000;
const NODE_MODULES = 'node_modules';
const COHERENCE_SEED_TIMEOUT_MS = 2 * 60_000;
const COHERENCE_SEED_MARKER = '.glimmervoid-coherence-seed';
const COHERENCE_SEED_STAGING_KEY = '@coherence-seed';
const STAGED_ROOT_INSTALL_KEY = '@staged-root-install';
const STAGED_INSTALL_FILES: readonly string[] = ['package.json', 'package-lock.json', '.npmrc'];
const LINK_LIST_MAX_BYTES = 64 * 1024 * 1024;
const INSTALL_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

type DependencyCloneOutcome = DependencyCloneSkip | { action: 'cloned'; dirs: string[]; skippedDirs: string[]; elapsedMs: number };
export type DependencySeedOutcome = { clone: DependencyCloneOutcome; install: DependencyInstallOutcome };
type DependencySeedRun = { blocksSpawn: Promise<boolean>; completion: Promise<DependencySeedOutcome | null> };
type SeedRequest = { mainCheckout: string; worktreeDir: string; signal: AbortSignal };
export type SeedDependencies = (request: SeedRequest) => DependencySeedRun;

const seedQueue = createSerialQueue();

export function seedWorktreeDependencies({ mainCheckout, worktreeDir, signal, hookConfigRelPaths }: SeedRequest & { hookConfigRelPaths: readonly string[] }): DependencySeedRun {
  const copyOnWriteCheck = canCloneMainInstallCopyOnWrite(mainCheckout, worktreeDir);
  const rootSeeding = copyOnWriteCheck
    .then((hasCopyOnWrite) => planCloneFor(mainCheckout, worktreeDir, hasCopyOnWrite))
    .catch(() => skipDependencyClone('failed'))
    .then((clonePlan) => seedCoherence(worktreeDir, signal, clonePlan.action === 'clone', hookConfigRelPaths))
    .catch(() => false);
  const completion = Promise.all([rootSeeding, copyOnWriteCheck])
    .then(([isRootSeeded, hasCopyOnWrite]) => seedQueue.run(() => seedInQueue(mainCheckout, worktreeDir, signal, isRootSeeded, hasCopyOnWrite), { signal }))
    .catch(() => null);
  const blocksSpawn = rootSeeding.then((isRootSeeded) =>
    isRootSeeded ? hookConfigsNeedUnseededPackages(worktreeDir, hookConfigRelPaths) : hookConfigsNeedNodeModules(worktreeDir, hookConfigRelPaths),
  );
  return { blocksSpawn, completion };
}

export async function canCloneCopyOnWrite(sourceFile: string, targetDir: string): Promise<boolean> {
  const probePath = path.join(targetDir, `.glimmervoid-copy-on-write-probe-${process.pid}-${crypto.randomUUID()}`);
  try {
    await fsp.copyFile(sourceFile, probePath, fs.constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    await fsp.rm(probePath, { force: true }).catch(() => {});
  }
}

async function canCloneMainInstallCopyOnWrite(mainCheckout: string, worktreeDir: string): Promise<boolean> {
  for (const kind of ['npm', 'pnpm'] as const satisfies readonly LockKind[]) {
    const installStatePath = path.join(mainCheckout, LOCKFILE_BY_KIND[kind].installState);
    if (await pathExists(installStatePath)) return canCloneCopyOnWrite(installStatePath, path.dirname(worktreeDir));
  }
  return false;
}

async function seedInQueue(mainCheckout: string, worktreeDir: string, signal: AbortSignal, isRootSeeded: boolean, hasCopyOnWrite: boolean): Promise<DependencySeedOutcome | null> {
  const clone = await cloneDependencies(mainCheckout, worktreeDir, hasCopyOnWrite).catch(() => skipDependencyClone('failed'));
  if (signal.aborted) return null;
  const install = await installDependencies(mainCheckout, worktreeDir, signal, isRootSeeded).catch((error: unknown) => unreadableInstallOutcome(error));
  if (signal.aborted) return null;
  const skippedDirs = clone.action === 'cloned' ? clone.skippedDirs : [];
  const reportedDirs = new Set([...install.unsupportedDirs, ...install.results.map((result) => result.dir)]);
  const emptyDirs = await dirsWithoutNodeModules(worktreeDir, skippedDirs.filter((dir) => !reportedDirs.has(dir)));
  return { clone, install: { ...install, unsupportedDirs: [...install.unsupportedDirs, ...emptyDirs] } };
}

async function seedCoherence(worktreeDir: string, signal: AbortSignal, willCloneRoot: boolean, hookConfigRelPaths: readonly string[]): Promise<boolean> {
  if (process.platform === 'win32' || signal.aborted) return false;
  const [hookConfigTexts, hasRootNodeModules, isSeedLeftover, npmLockText, rootPackageJsonText] = await Promise.all([
    readHookConfigTexts(worktreeDir, hookConfigRelPaths),
    pathExists(path.join(worktreeDir, NODE_MODULES)),
    pathExists(path.join(worktreeDir, NODE_MODULES, COHERENCE_SEED_MARKER)),
    readTextOrNull(path.join(worktreeDir, LOCKFILE_BY_KIND.npm.lockfile)),
    readTextOrNull(path.join(worktreeDir, 'package.json')),
  ]);
  if (!hookConfigTexts.some((configText) => configText !== null && runsCoherence(configText))) return false;
  if (hasRootNodeModules) return isSeedLeftover;
  if (willCloneRoot) return false;
  const version = coherenceSeedVersion(npmLockText, rootPackageJsonText);
  if (!version) return false;
  const stagingDir = stagingPathFor(worktreeDir, COHERENCE_SEED_STAGING_KEY);
  try {
    await prepareStagingDir(stagingDir);
    await fsp.writeFile(path.join(stagingDir, 'package.json'), '{"private":true}\n');
    await copyIfPresent(path.join(worktreeDir, '.npmrc'), path.join(stagingDir, '.npmrc'));
    const installPath = await resolveInstallPath(['npm']);
    if (installPath.tools.some((tool) => !tool.path)) return false;
    const seeded = await runCommand('npm', coherenceSeedArgs(version), {
      cwd: stagingDir,
      timeoutMs: COHERENCE_SEED_TIMEOUT_MS,
      maxBuffer: INSTALL_OUTPUT_MAX_BYTES,
      replaceEnv: installEnvFrom(process.env, installPath.extraPathEntries),
      signal,
    });
    if (!seeded.ok || signal.aborted) return false;
    await fsp.writeFile(path.join(stagingDir, NODE_MODULES, COHERENCE_SEED_MARKER), '');
    return await renamed(path.join(stagingDir, NODE_MODULES), path.join(worktreeDir, NODE_MODULES));
  } finally {
    await removeTree(stagingDir);
  }
}

function readHookConfigTexts(worktreeDir: string, hookConfigRelPaths: readonly string[]): Promise<(string | null)[]> {
  return Promise.all(hookConfigRelPaths.map((relPath) => readTextOrNull(path.join(worktreeDir, relPath))));
}

async function hookConfigsNeedNodeModules(worktreeDir: string, hookConfigRelPaths: readonly string[]): Promise<boolean> {
  const hookConfigTexts = await readHookConfigTexts(worktreeDir, hookConfigRelPaths);
  return hookConfigTexts.some((configText) => configText !== null && (configText.includes('node_modules') || runsCoherence(configText)));
}

async function hookConfigsNeedUnseededPackages(worktreeDir: string, hookConfigRelPaths: readonly string[]): Promise<boolean> {
  const hookConfigTexts = await readHookConfigTexts(worktreeDir, hookConfigRelPaths);
  return hookConfigTexts.some((configText) => configText !== null && mentionsNodeModulesBeyondCoherence(configText));
}

async function installDependencies(mainCheckout: string, worktreeDir: string, signal: AbortSignal, isRootSeeded: boolean): Promise<DependencyInstallOutcome> {
  const startedAt = performance.now();
  const worktreePackageDirFacts = (await listPackageDirFacts(worktreeDir)).map((facts) => (isRootSeeded && facts.dir === '.' ? { ...facts, hasNodeModules: false } : facts));
  const packageDirFacts = await packageDirsTheMainCheckoutInstalls(mainCheckout, worktreePackageDirFacts);
  const plan = planDependencyInstall(process.platform, packageDirFacts);
  const results: InstallResult[] = [];
  if (!plan.installs.length) return { results, unsupportedDirs: plan.unsupportedDirs, elapsedMs: Math.round(performance.now() - startedAt) };
  const installPath = await resolveInstallPath(plan.installs.map((install) => install.command));
  const runEnv = { env: installEnvFrom(process.env, installPath.extraPathEntries), searchedPath: installPath.searchedPathEntries.join(path.delimiter) };
  const missingTools = new Set(installPath.tools.filter((tool) => !tool.path).map((tool) => tool.name));
  for (const install of plan.installs) {
    if (signal.aborted) break;
    if (missingTools.has(install.command)) {
      console.log(`[dependency-clone] ${install.command} not found for ${path.join(worktreeDir, install.dir)}; searched ${runEnv.searchedPath}`);
      results.push(installFailed(install, `${install.command} was not found`, 'tool-missing', [], runEnv.searchedPath, { tool: install.tool, tool_major: null, cause: 'tool-missing' }));
      continue;
    }
    const isStagedRootInstall = isRootSeeded && install.dir === '.' && install.command === 'npm';
    const mainPackageDir = path.join(mainCheckout, install.dir);
    const result = await (isStagedRootInstall ? runStagedRootInstall(mainPackageDir, worktreeDir, install, runEnv, signal) : runInstall(mainPackageDir, worktreeDir, install, runEnv, signal));
    results.push(await withUnbuiltPackagesRebuilt(path.join(worktreeDir, install.dir), install, result, runEnv, signal));
  }
  return { results, unsupportedDirs: plan.unsupportedDirs, elapsedMs: Math.round(performance.now() - startedAt) };
}

async function packageDirsTheMainCheckoutInstalls(mainCheckout: string, packageDirs: readonly PackageDirFacts[]): Promise<PackageDirFacts[]> {
  if (!(await pathExists(path.join(mainCheckout, NODE_MODULES)))) return [...packageDirs];
  const installedPackageDirs: PackageDirFacts[] = [];
  for (const packageDir of packageDirs) {
    if (await isLeftUninstalledInMainCheckout(mainCheckout, packageDir.dir)) continue;
    installedPackageDirs.push(packageDir);
  }
  return installedPackageDirs;
}

async function isLeftUninstalledInMainCheckout(mainCheckout: string, relativeDir: string): Promise<boolean> {
  if (relativeDir === '.') return false;
  const mainPackageDir = path.join(mainCheckout, relativeDir);
  if (!(await pathExists(path.join(mainPackageDir, 'package.json')))) return false;
  return !(await pathExists(path.join(mainPackageDir, NODE_MODULES)));
}

async function listTrackedPackageDirs(worktreeDir: string): Promise<string[]> {
  const tracked = await runGit(['ls-files', '-z', '--', 'package.json', '**/package.json'], { cwd: worktreeDir, trim: false });
  if (!tracked.ok) return [];
  return packageDirsFromTrackedFiles(tracked.out.split('\0').filter(Boolean));
}

async function listPackageDirFacts(worktreeDir: string): Promise<PackageDirFacts[]> {
  const packageDirs: PackageDirFacts[] = [];
  for (const relativeDir of await listTrackedPackageDirs(worktreeDir)) {
    const packageDir = path.join(worktreeDir, relativeDir);
    const lockfiles: string[] = [];
    for (const lockfile of KNOWN_LOCKFILES) {
      if (await pathExists(path.join(packageDir, lockfile))) lockfiles.push(lockfile);
    }
    packageDirs.push({ dir: relativeDir, hasNodeModules: await pathExists(path.join(packageDir, NODE_MODULES)), lockfiles });
  }
  return packageDirs;
}

async function runInstall(mainPackageDir: string, worktreeDir: string, install: PlannedInstall, runEnv: InstallRunEnv, signal: AbortSignal): Promise<InstallResult> {
  const packageDir = path.join(worktreeDir, install.dir);
  const run = await runInstallCommand(packageDir, install, runEnv, signal);
  if (run.ok) return installSucceeded(install, await copyInstallScriptPackages(install, mainPackageDir, packageDir));
  await removeTree(path.join(packageDir, NODE_MODULES));
  const failure = await installRunFailed(install, run, packageDir, runEnv);
  if (!failure.ok && failure.kind === 'folder-missing') console.log(`[dependency-clone] skipped ${packageDir}: the folder no longer exists`);
  if (isUnreadablePnpmLockfileFailure(failure)) console.log(`[dependency-clone] skipped ${packageDir}: the local pnpm cannot read its pnpm-lock.yaml (ERR_PNPM_LOCKFILE_BREAKING_CHANGE)`);
  return failure;
}

async function runStagedRootInstall(mainPackageDir: string, worktreeDir: string, install: PlannedInstall, runEnv: InstallRunEnv, signal: AbortSignal): Promise<InstallResult> {
  const stagingDir = stagingPathFor(worktreeDir, STAGED_ROOT_INSTALL_KEY);
  const previousNodeModules = `${stagingDir}-previous`;
  try {
    await prepareStagingDir(stagingDir);
    await removeTree(previousNodeModules);
    for (const file of STAGED_INSTALL_FILES) await copyIfPresent(path.join(worktreeDir, file), path.join(stagingDir, file));
    const run = await runInstallCommand(stagingDir, install, runEnv, signal);
    if (!run.ok) return await installRunFailed(install, run, stagingDir, runEnv);
    const unbuiltPackages = await copyInstallScriptPackages(install, mainPackageDir, stagingDir);
    const isSwapped = await swapNodeModules(path.join(stagingDir, NODE_MODULES), path.join(worktreeDir, NODE_MODULES), previousNodeModules);
    if (isSwapped) return installSucceeded(install, unbuiltPackages);
    return installFailed(install, 'could not move the installed node_modules into the worktree', 'failed', [], runEnv.searchedPath, { tool: install.tool, tool_major: null, cause: 'other' });
  } finally {
    await removeTree(stagingDir);
    await removeTree(previousNodeModules);
  }
}

async function swapNodeModules(stagedNodeModules: string, liveNodeModules: string, previousNodeModules: string): Promise<boolean> {
  const hasLiveNodeModules = await pathExists(liveNodeModules);
  if (hasLiveNodeModules && !(await renamed(liveNodeModules, previousNodeModules))) return false;
  if (await renamed(stagedNodeModules, liveNodeModules)) return true;
  if (hasLiveNodeModules) await renamed(previousNodeModules, liveNodeModules);
  return false;
}

async function withUnbuiltPackagesRebuilt(packageDir: string, install: PlannedInstall, result: InstallResult, runEnv: InstallRunEnv, signal: AbortSignal): Promise<InstallResult> {
  if (!result.ok || result.unbuiltPackages.length === 0) return result;
  const rebuild = await runInstallCommand(packageDir, { ...install, args: rebuildArgsFor(result.unbuiltPackages) }, runEnv, signal);
  if (rebuild.ok) return { ...result, unbuiltPackages: [] };
  console.log(`[dependency-clone] npm rebuild in ${packageDir} failed: ${lastOutputLineOf(rebuild.stderr ?? '') || lastOutputLineOf(rebuild.err) || 'no output'}`);
  return result;
}

type InstallRunEnv = { env: NodeJS.ProcessEnv; searchedPath: string };

function runInstallCommand(cwd: string, install: PlannedInstall, runEnv: InstallRunEnv, signal: AbortSignal): Promise<CommandResult> {
  return runCommand(install.command, install.args, {
    cwd,
    timeoutMs: INSTALL_TIMEOUT_MS,
    maxBuffer: INSTALL_OUTPUT_MAX_BYTES,
    replaceEnv: runEnv.env,
    keepStdoutOnFailure: true,
    signal,
  });
}

function installSucceeded(install: PlannedInstall, unbuiltPackages: string[]): InstallResult {
  return { dir: install.dir, command: [install.command, ...install.args].join(' '), ok: true, unbuiltPackages };
}

async function copyInstallScriptPackages(install: PlannedInstall, mainPackageDir: string, installedPackageDir: string): Promise<string[]> {
  if (install.command !== 'npm') return [];
  const installStatePath = LOCKFILE_BY_KIND.npm.installState;
  const [worktreeInstalledLockText, mainInstalledLockText] = await Promise.all([
    readTextOrNull(path.join(installedPackageDir, installStatePath)),
    readTextOrNull(path.join(mainPackageDir, installStatePath)),
  ]);
  const plan = planInstallScriptCopies(worktreeInstalledLockText, mainInstalledLockText);
  const unbuiltPackages = [...plan.unbuilt];
  for (const installPath of plan.copies) {
    const isCopied = await replacedWithCopy(path.join(mainPackageDir, installPath), path.join(installedPackageDir, installPath));
    if (!isCopied) unbuiltPackages.push(installPath);
  }
  return unbuiltPackages;
}

async function replacedWithCopy(source: string, destination: string): Promise<boolean> {
  const incomingCopy = `${destination}.glimmervoid-copy`;
  const outgoingCopy = `${destination}.glimmervoid-replaced`;
  try {
    await removeTree(incomingCopy);
    await fsp.cp(source, incomingCopy, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    return await swapNodeModules(incomingCopy, destination, outgoingCopy);
  } catch {
    return false;
  } finally {
    await removeTree(incomingCopy);
    await removeTree(outgoingCopy);
  }
}

async function installRunFailed(install: PlannedInstall, run: CommandResult, cwd: string, runEnv: InstallRunEnv): Promise<InstallResult> {
  const reason = installFailureReasonOf({ stdout: run.out, stderr: run.stderr ?? '', execError: run.err });
  const outputTail = outputTailOf(run.out, run.stderr ?? '', run.err);
  const kind = await installFailureKindOf(run, cwd);
  if (kind === 'folder-missing') return installFailed(install, reason, kind, outputTail, runEnv.searchedPath, null);
  const fullOutput = [reason, run.out, run.stderr ?? '', run.err].join('\n');
  const report = { tool: install.tool, tool_major: await toolMajorVersionIn(cwd, install, runEnv), cause: installFailureCauseOf(kind, fullOutput) };
  return installFailed(install, reason, kind, outputTail, runEnv.searchedPath, report);
}

const TOOL_VERSION_TIMEOUT_MS = 5_000;

async function toolMajorVersionIn(cwd: string, install: PlannedInstall, runEnv: InstallRunEnv): Promise<number | null> {
  const version = await runCommand(install.command, ['--version'], { cwd, timeoutMs: TOOL_VERSION_TIMEOUT_MS, replaceEnv: runEnv.env });
  return version.ok ? majorVersionOf(version.out) : null;
}

async function installFailureKindOf(run: CommandResult, cwd: string): Promise<InstallFailureKind> {
  if (run.timedOut === true) return 'timed-out';
  if (!isSpawnNotFound(run.error)) return 'failed';
  if (!(await pathExists(cwd))) return 'folder-missing';
  return 'tool-missing';
}

function isSpawnNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function installFailed(install: PlannedInstall, lastOutputLine: string, kind: InstallFailureKind, outputTail: string[], searchedPath: string, report: DependencyInstallFailureReport | null): InstallResult {
  return { dir: install.dir, command: [install.command, ...install.args].join(' '), ok: false, kind, lastOutputLine, outputTail, searchedPath, report };
}

async function prepareStagingDir(stagingDir: string): Promise<void> {
  await removeTree(stagingDir);
  await fsp.mkdir(stagingDir, { recursive: true });
}

async function copyIfPresent(source: string, destination: string): Promise<void> {
  await fsp.copyFile(source, destination).catch((error: unknown) => {
    if (isMissingFileError(error)) return;
    throw error;
  });
}

function renamed(from: string, to: string): Promise<boolean> {
  return fsp.rename(from, to).then(() => true, () => false);
}

async function dirsWithoutNodeModules(worktreeDir: string, relativeDirs: readonly string[]): Promise<string[]> {
  const emptyDirs: string[] = [];
  for (const relativeDir of relativeDirs) {
    if (!(await pathExists(path.join(worktreeDir, relativeDir, NODE_MODULES)))) emptyDirs.push(relativeDir);
  }
  return emptyDirs;
}

function unreadableInstallOutcome(error: unknown): DependencyInstallOutcome {
  return {
    results: [{ dir: '.', command: '', ok: false, kind: 'failed', lastOutputLine: errorMessage(error), outputTail: outputTailOf(errorMessage(error)), searchedPath: process.env.PATH ?? '', report: null }],
    unsupportedDirs: [],
    elapsedMs: 0,
  };
}

async function planCloneFor(mainCheckout: string, worktreeDir: string, hasCopyOnWrite: boolean): Promise<DependencyClonePlan | DependencyCloneSkip> {
  if (!cloneFlagsFor(process.platform)) return skipDependencyClone('platform');
  const [lock, worktreeHasNodeModules, mainHasNodeModules, mainStat, worktreeParentStat, nestedPackageDirs] = await Promise.all([
    readLock(mainCheckout, worktreeDir),
    pathExists(path.join(worktreeDir, NODE_MODULES)),
    pathExists(path.join(mainCheckout, NODE_MODULES)),
    fsp.stat(mainCheckout),
    fsp.stat(path.dirname(worktreeDir)),
    listNestedPackageDirs(mainCheckout, worktreeDir),
  ]);
  return planDependencyClone({
    worktreeHasNodeModules,
    mainHasNodeModules,
    lock,
    canCloneCopyOnWrite: hasCopyOnWrite,
    mainDevice: mainStat.dev,
    worktreeParentDevice: worktreeParentStat.dev,
    nestedPackageDirs,
  });
}

async function cloneDependencies(mainCheckout: string, worktreeDir: string, hasCopyOnWrite: boolean): Promise<DependencyCloneOutcome> {
  const startedAt = performance.now();
  const cloneFlags = cloneFlagsFor(process.platform);
  if (!cloneFlags) return skipDependencyClone('platform');
  const plan = await planCloneFor(mainCheckout, worktreeDir, hasCopyOnWrite);
  if (plan.action === 'skip') return plan;
  const stagedDirs = plan.dirs.map((relativeDir) => ({
    relativeDir,
    sourcePath: path.join(mainCheckout, relativeDir, NODE_MODULES),
    stagingPath: stagingPathFor(worktreeDir, relativeDir),
  }));
  const markerPath = `${stagingPathFor(worktreeDir, '')}.started`;
  await fsp.writeFile(markerPath, '');
  try {
    const stagingFailure = await stageAll(stagedDirs, cloneFlags, markerPath);
    if (stagingFailure) {
      await discardStaged(stagedDirs);
      return skipDependencyClone(stagingFailure);
    }
  } finally {
    await fsp.rm(markerPath, { force: true });
  }
  const landedDirs: string[] = [];
  for (const { relativeDir, stagingPath } of stagedDirs) {
    const isLanded = await renamed(stagingPath, path.join(worktreeDir, relativeDir, NODE_MODULES));
    if (isLanded) {
      landedDirs.push(relativeDir);
      continue;
    }
    await removeTree(stagingPath);
  }
  if (!landedDirs.length) return skipDependencyClone('present');
  return { action: 'cloned', dirs: landedDirs, skippedDirs: plan.skippedDirs, elapsedMs: Math.round(performance.now() - startedAt) };
}

type StagedDir = { relativeDir: string; sourcePath: string; stagingPath: string };

async function stageAll(stagedDirs: readonly StagedDir[], cloneFlags: readonly string[], markerPath: string): Promise<'failed' | 'outside-link' | 'torn' | null> {
  for (const { relativeDir, sourcePath, stagingPath } of stagedDirs) {
    await removeTree(stagingPath);
    const cloned = await runCommand('cp', [...cloneFlags, sourcePath, stagingPath], { timeoutMs: CLONE_TIMEOUT_MS });
    if (!cloned.ok) return 'failed';
    for (const cacheDir of CLONED_CACHE_DIRS) await removeTree(path.join(stagingPath, cacheDir));
    const linkCheck = await findLinkOutsideCheckout(relativeDir, stagingPath);
    if (linkCheck) return linkCheck;
  }
  for (const { sourcePath } of stagedDirs) {
    const tornCheck = await checkSourceChangedSince(sourcePath, markerPath);
    if (tornCheck) return tornCheck;
  }
  return null;
}

export async function checkSourceChangedSince(sourcePath: string, markerPath: string): Promise<'failed' | 'torn' | null> {
  const changedDuringClone = await runCommand('find', [sourcePath, '-cnewer', markerPath, '-print', '-quit'], { timeoutMs: CLONE_TIMEOUT_MS });
  if (!changedDuringClone.ok) return 'failed';
  if (changedDuringClone.out) return 'torn';
  return null;
}

const MAX_SYMLINK_HOPS = 16;

function normalizePosixRelative(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

async function resolveStagedSymlinkChain(
  pathPrefixInCheckout: string,
  stagingPath: string,
  linkPathInCheckout: string,
  initialTarget: string,
  isDisallowedResolvedPath?: (resolvedSegments: readonly string[]) => boolean,
): Promise<boolean> {
  const normalizedPrefix = normalizePosixRelative(pathPrefixInCheckout).replace(/\/+$/, '');
  const prefixSegments = normalizedPrefix ? normalizedPrefix.split('/').filter(Boolean) : [];
  if (!isLinkInsideCheckout(linkPathInCheckout, initialTarget)) return false;

  const linkSegments = normalizePosixRelative(linkPathInCheckout).split('/').filter(Boolean);
  const resolvedSegments = linkSegments.slice(0, -1);
  let pendingSegments = initialTarget.replace(/\\/g, '/').split('/').filter(Boolean);
  let hops = 0;

  while (pendingSegments.length > 0) {
    const segment = pendingSegments.shift();
    if (segment === undefined || segment === '.') continue;
    if (segment === '..') {
      if (resolvedSegments.length === 0) return false;
      resolvedSegments.pop();
      continue;
    }
    resolvedSegments.push(segment);
    const isInsideStagedPrefix = prefixSegments.every((prefixSegment, index) => resolvedSegments[index] === prefixSegment);
    if (!isInsideStagedPrefix || resolvedSegments.length <= prefixSegments.length) continue;
    const relativeToStaging = resolvedSegments.slice(prefixSegments.length);
    const diskPath = path.join(stagingPath, ...relativeToStaging);
    const entryStat = await fsp.lstat(diskPath).catch(() => null);
    if (!entryStat?.isSymbolicLink()) continue;
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return false;
    const nextTarget = await fsp.readlink(diskPath).catch(() => null);
    if (nextTarget === null) return false;
    if (path.isAbsolute(nextTarget) || path.posix.isAbsolute(nextTarget.replace(/\\/g, '/'))) return false;
    resolvedSegments.pop();
    pendingSegments = [...nextTarget.replace(/\\/g, '/').split('/').filter(Boolean), ...pendingSegments];
  }
  if (isDisallowedResolvedPath?.(resolvedSegments)) return false;
  return true;
}

export async function findEscapingSymlink(
  pathPrefixInCheckout: string,
  stagingPath: string,
  isDisallowedResolvedPath?: (resolvedSegments: readonly string[]) => boolean,
): Promise<'failed' | 'outside-link' | null> {
  const links = await runCommand('find', [stagingPath, '-type', 'l', '-print0'], { timeoutMs: CLONE_TIMEOUT_MS, maxBuffer: LINK_LIST_MAX_BYTES, trim: false });
  if (!links.ok) return 'failed';
  for (const linkPath of links.out.split('\0').filter(Boolean)) {
    const linkTarget = await fsp.readlink(linkPath).catch(() => null);
    if (linkTarget === null) return 'failed';
    const linkPathInCheckout = path.join(pathPrefixInCheckout, path.relative(stagingPath, linkPath));
    if (!(await resolveStagedSymlinkChain(pathPrefixInCheckout, stagingPath, linkPathInCheckout, linkTarget, isDisallowedResolvedPath))) return 'outside-link';
  }
  return null;
}

async function findLinkOutsideCheckout(relativeDir: string, stagingPath: string): Promise<'failed' | 'outside-link' | null> {
  return findEscapingSymlink(path.join(relativeDir, NODE_MODULES), stagingPath);
}

async function readLock(mainDir: string, worktreeDir: string): Promise<DependencyLock | null> {
  for (const kind of ['npm', 'pnpm'] as const satisfies readonly LockKind[]) {
    const worktreeLockText = await readTextOrNull(path.join(worktreeDir, LOCKFILE_BY_KIND[kind].lockfile));
    if (worktreeLockText === null) continue;
    const mainStateText = await readTextOrNull(path.join(mainDir, LOCKFILE_BY_KIND[kind].installState));
    return { kind, worktreeLockText, mainStateText };
  }
  return null;
}

async function listNestedPackageDirs(mainCheckout: string, worktreeDir: string): Promise<NestedPackageDir[]> {
  const nestedDirs: NestedPackageDir[] = [];
  for (const relativeDir of await listTrackedPackageDirs(worktreeDir)) {
    if (relativeDir === '.') continue;
    if (await pathExists(path.join(worktreeDir, relativeDir, NODE_MODULES))) continue;
    if (!(await pathExists(path.join(mainCheckout, relativeDir, NODE_MODULES)))) continue;
    const mainPackageDir = path.join(mainCheckout, relativeDir);
    const worktreePackageDir = path.join(worktreeDir, relativeDir);
    nestedDirs.push({
      dir: relativeDir,
      ownLock: await readLock(mainPackageDir, worktreePackageDir),
      hasAnyLockfile: await hasAnyLockfile([mainPackageDir, worktreePackageDir]),
    });
  }
  return nestedDirs;
}

async function hasAnyLockfile(packageDirs: readonly string[]): Promise<boolean> {
  for (const packageDir of packageDirs) {
    for (const lockfile of KNOWN_LOCKFILES) {
      if (await pathExists(path.join(packageDir, lockfile))) return true;
    }
  }
  return false;
}

async function discardStaged(stagedDirs: readonly StagedDir[]): Promise<void> {
  for (const { stagingPath } of stagedDirs) await removeTree(stagingPath);
}

async function removeTree(target: string): Promise<void> {
  if (!(await pathExists(target))) return;
  await runCommand('rm', ['-rf', target], { timeoutMs: CLONE_TIMEOUT_MS });
}

function pathExists(target: string): Promise<boolean> {
  return fsp.lstat(target).then(() => true, () => false);
}

function readTextOrNull(file: string): Promise<string | null> {
  return fsp.readFile(file, 'utf8').then((text) => text, () => null);
}
