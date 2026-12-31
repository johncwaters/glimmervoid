import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { clock } from '../shared/clock.ts';
import type { RepositoryCloneJob } from '../shared/contracts/control/settings-messages.ts';
import { spawn } from './child-process-safe.ts';
import { cloneProgressOf, inFlightCloneFolderName, inFlightCloneOwnerOf, isInterruptedClone, sourcesToStart } from './core/clone-jobs-core.ts';
import { cloneJobNameOf } from '../shared/repository-clone-name.ts';
import { newRepoNameProblem } from '../shared/new-repository-name.ts';
import type { InFlightCloneOwner } from './core/clone-jobs-core.ts';
import { runGh, runGit } from './git/git-exec.ts';
import { isProcessRunning } from './process-running.ts';
import { CLONE_SAFETY_ARGS, GITHUB_INSTALLATION_REPOS_JQ_FILTER, GITHUB_USER_INSTALLATIONS_PATH, GITHUB_USER_INSTALLATION_IDS_JQ_FILTER, GITHUB_USER_REPOS_JQ_FILTER, GITHUB_USER_REPOS_PATH, chooseGithubCredential, cloneEnvOf, cloneModeArgs, envOutsideAnyRepository, githubInstallationIdsFromLines, githubReposFromLines, githubUserInstallationReposPath, isPartialCloneUnsupportedError, mergedGithubRepos, parseRepositorySource } from './core/repository-source-core.ts';
import type { GithubCredential, GithubRepo, ParsedRepositorySource } from './core/repository-source-core.ts';
import { githubRepoSlugFromRemote } from '../shared/git-text.ts';
import { glimmervoidHomeDir } from './config-store.ts';
import { SHARED_REPO_CACHE_DIRNAME, findCachedRepoDir } from './git/repo-cache.ts';
import { parseJsonOrNull } from '../shared/coerce.ts';
import { removeFolderTree } from './trash-folder.ts';

const CLONE_TIMEOUT_MS = 10 * 60_000;
const GH_TIMEOUT_MS = 20_000;
const GH_LIST_TIMEOUT_MS = 60_000;
const GH_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const CLONE_STDERR_TAIL_CHARS = 4_000;
const LINE_BREAKS_RE = /[\r\n]+/;
const CLONE_CHANGE_EVENT = 'change';
const LONGEST_CLONE_MS = CLONE_TIMEOUT_MS + 60_000;
const THIS_RUN: InFlightCloneOwner = { pid: process.pid, runId: crypto.randomBytes(4).toString('hex') };
const TAKEN_FOLDER_CODES: ReadonlySet<string> = new Set(['EEXIST', 'ENOTEMPTY', 'ENOTDIR']);
const PASSING_LOCK_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MOVE_ATTEMPTS = 20;
const MOVE_RETRY_WAIT_MS = 500;

const FIRST_COMMIT_MESSAGE = 'First commit';
const FALLBACK_COMMIT_IDENTITY: readonly string[] = ['-c', 'user.name=Glimmervoid', '-c', 'user.email=glimmervoid@localhost'];

type CloneOutcome = { ok: true; path: string } | { ok: false; error: string };
type CloneWaitOutcome = { ok: true; path: string } | { ok: false; error: string } | { ok: false; aborted: true };
type CloneWatch = { signal: AbortSignal; onProgress: (progress: string) => void };
type CloneRun = { ok: boolean; err: string };

function lastLineOf(text: string): string {
  return text.trim().split(LINE_BREAKS_RE).filter(Boolean).at(-1) ?? text.trim();
}

function errorCodeOf(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : '';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function alreadyExistsText(target: string): string {
  return `${target} already exists; open it from the project list, or remove it first`;
}

async function claimWorkingFolder(cloneRoot: string, target: string, workingFolder: string): Promise<string | null> {
  const rootError = await fs.promises.mkdir(cloneRoot, { recursive: true }).then(() => null, (error: unknown) => `cannot create the repository folder ${cloneRoot}: ${messageOf(error)}`);
  if (rootError) return rootError;
  if (await isTaken(target)) return alreadyExistsText(target);
  return fs.promises.mkdir(workingFolder).then(() => null, (error: unknown) => {
    if (errorCodeOf(error) === 'EEXIST') return `another clone into ${target} is running`;
    return `cannot create ${workingFolder}: ${messageOf(error)}`;
  });
}

function isTaken(target: string): Promise<boolean> {
  return fs.promises.lstat(target).then(() => true, () => false);
}

async function moveIntoPlace(workingFolder: string, target: string, attemptsLeft = MOVE_ATTEMPTS): Promise<string | null> {
  if (await isTaken(target)) return alreadyExistsText(target);
  const moveError = await fs.promises.rename(workingFolder, target).then(() => null, (error: unknown) => error);
  if (moveError === null) return null;
  if (TAKEN_FOLDER_CODES.has(errorCodeOf(moveError))) return alreadyExistsText(target);
  if (!PASSING_LOCK_CODES.has(errorCodeOf(moveError)) || attemptsLeft <= 1) return `cannot move the clone to ${target}: ${messageOf(moveError)}`;
  await new Promise((resolve) => setTimeout(resolve, MOVE_RETRY_WAIT_MS));
  return moveIntoPlace(workingFolder, target, attemptsLeft - 1);
}

type CloneTarget = { parsed: ParsedRepositorySource; workingFolder: string; cloneRoot: string; watch: CloneWatch };
type CloneMode = { isFullHistory: boolean; referenceDir: string | null };

function cloneInto(target: CloneTarget, githubToken: string | null, modeArgs: readonly string[]): Promise<CloneRun> {
  return new Promise((resolve) => {
    let stderrTail = '';
    const git = spawn('git', [...CLONE_SAFETY_ARGS, 'clone', '--progress', ...modeArgs, '--', target.parsed.url, target.workingFolder], {
      cwd: target.cloneRoot,
      env: { ...process.env, ...cloneEnvOf(target.parsed, githubToken, process.env.GIT_SSH_COMMAND), GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
      signal: target.watch.signal,
      timeout: CLONE_TIMEOUT_MS,
    });
    git.stderr?.setEncoding('utf8');
    git.stderr?.on('data', (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-CLONE_STDERR_TAIL_CHARS);
      target.watch.onProgress(cloneProgressOf(stderrTail));
    });
    git.once('error', (error) => resolve({ ok: false, err: stderrTail || messageOf(error) }));
    git.once('close', (exitCode) => resolve({ ok: exitCode === 0, err: stderrTail }));
  });
}

async function referenceDirForClone(parsed: ParsedRepositorySource, cacheRoot: string | null, isFullHistory: boolean): Promise<string | null> {
  if (isFullHistory || !cacheRoot) return null;
  const slug = githubRepoSlugFromRemote(parsed.url);
  if (!slug) return null;
  return findCachedRepoDir(cacheRoot, slug);
}

async function cloneRepository({ source, cloneRoot, githubToken, watch, isFullHistory = false, cacheRoot = null }: { source: string; cloneRoot: string; githubToken: string | null; watch: CloneWatch; isFullHistory?: boolean; cacheRoot?: string | null }): Promise<CloneOutcome> {
  const parsed = parseRepositorySource(source);
  if (!parsed.ok) return parsed;
  const target = path.join(cloneRoot, parsed.repoName);
  const workingFolder = path.join(cloneRoot, inFlightCloneFolderName(THIS_RUN, parsed.repoName));
  const claimError = await claimWorkingFolder(cloneRoot, target, workingFolder);
  if (claimError) return { ok: false, error: claimError };
  try {
    const referenceDir = await referenceDirForClone(parsed, cacheRoot, isFullHistory);
    const cloneError = await cloneWithTokenFallback({ parsed, workingFolder, cloneRoot, watch }, githubToken, { isFullHistory, referenceDir });
    if (cloneError) return { ok: false, error: cloneError };
    const moveError = await moveIntoPlace(workingFolder, target);
    return moveError ? { ok: false, error: moveError } : { ok: true, path: target };
  } finally {
    await removeFolderTree(workingFolder).catch(() => {});
  }
}

async function createRepository({ name, cloneRoot }: { name: string; cloneRoot: string }): Promise<CloneOutcome> {
  const nameProblem = newRepoNameProblem(name);
  if (nameProblem) return { ok: false, error: nameProblem };
  const target = path.join(cloneRoot, name);
  const workingFolder = path.join(cloneRoot, inFlightCloneFolderName(THIS_RUN, name));
  const claimError = await claimWorkingFolder(cloneRoot, target, workingFolder);
  if (claimError) return { ok: false, error: claimError };
  try {
    await fs.promises.writeFile(path.join(workingFolder, 'README.md'), `# ${name}\n`);
    const commitError = await commitFirstFiles(workingFolder);
    if (commitError) return { ok: false, error: `could not create ${name}: ${commitError}` };
    const moveError = await moveIntoPlace(workingFolder, target);
    return moveError ? { ok: false, error: moveError } : { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: `could not create ${name}: ${messageOf(error)}` };
  } finally {
    await fs.promises.rm(workingFolder, { recursive: true, force: true }).catch(() => {});
  }
}

async function commitFirstFiles(repositoryFolder: string): Promise<string | null> {
  const commitArguments = ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', FIRST_COMMIT_MESSAGE];
  const options = { cwd: repositoryFolder, replaceEnv: envOutsideAnyRepository(process.env) };
  for (const gitArguments of [['init'], ['symbolic-ref', 'HEAD', 'refs/heads/main'], ['add', 'README.md']]) {
    const prepared = await runGit(gitArguments, options);
    if (!prepared.ok) return lastLineOf(prepared.err);
  }
  const committed = await runGit(commitArguments, options);
  if (committed.ok) return null;
  const committedWithFallback = await runGit([...FALLBACK_COMMIT_IDENTITY, ...commitArguments], options);
  return committedWithFallback.ok ? null : lastLineOf(committedWithFallback.err);
}

async function resetWorkingFolder(workingFolder: string): Promise<void> {
  await removeFolderTree(workingFolder);
  await fs.promises.mkdir(workingFolder);
}

async function cloneWithModeFallback(target: CloneTarget, githubToken: string | null, mode: CloneMode): Promise<{ run: CloneRun; isFullHistory: boolean }> {
  const cloned = await cloneInto(target, githubToken, cloneModeArgs({ fullHistory: mode.isFullHistory, referenceDir: mode.referenceDir }));
  if (cloned.ok || mode.isFullHistory || target.watch.signal.aborted || !isPartialCloneUnsupportedError(cloned.err)) return { run: cloned, isFullHistory: mode.isFullHistory };
  await resetWorkingFolder(target.workingFolder);
  return { run: await cloneInto(target, githubToken, []), isFullHistory: true };
}

async function cloneWithTokenFallback(target: CloneTarget, githubToken: string | null, mode: CloneMode): Promise<string | null> {
  const firstAttempt = await cloneWithModeFallback(target, githubToken, mode);
  if (firstAttempt.run.ok) return null;
  const failureText = `git clone ${target.parsed.url} failed: ${lastLineOf(firstAttempt.run.err)}`;
  if (!githubToken || !target.parsed.isGithubHttps || target.watch.signal.aborted) return failureText;
  await resetWorkingFolder(target.workingFolder);
  const nextMode: CloneMode = { isFullHistory: firstAttempt.isFullHistory, referenceDir: firstAttempt.isFullHistory ? null : mode.referenceDir };
  const withoutToken = await cloneWithModeFallback(target, null, nextMode);
  return withoutToken.run.ok ? null : failureText;
}

async function removeInterruptedCloneFolders(cloneRoots: readonly string[], { log = console.log, nowMs = clock.nowMs }: { log?: (line: string) => void; nowMs?: () => number } = {}): Promise<void> {
  for (const cloneRoot of cloneRoots) {
    const folderNames = await fs.promises.readdir(cloneRoot).catch((): string[] => []);
    for (const folderName of folderNames) {
      const owner = inFlightCloneOwnerOf(folderName);
      if (owner === null) continue;
      const folderPath = path.join(cloneRoot, folderName);
      const folderStat = await fs.promises.lstat(folderPath).catch(() => null);
      if (folderStat === null || !folderStat.isDirectory()) continue;
      const isInterrupted = isInterruptedClone({ owner, ageMs: nowMs() - folderStat.mtimeMs }, THIS_RUN, { isOwnerRunning: isProcessRunning(owner.pid), longestCloneMs: LONGEST_CLONE_MS });
      if (!isInterrupted) continue;
      const removalError = await removeFolderTree(folderPath).then(() => null, messageOf);
      log(removalError ? `[clone] could not remove ${folderPath}: ${removalError}` : `[clone] removed ${folderPath}, left by a clone that was running when Glimmervoid stopped`);
    }
  }
}

type CloneJob = RepositoryCloneJob & { repoName: string; stop: AbortController; isFullHistory: boolean };
type CloneJobsOptions = {
  cloneRootFor: () => Promise<string>;
  tokenFor: (source: string) => Promise<string | null>;
  onCloned: (cloneRoot: string) => void;
  cacheRoot?: string | null;
  log?: (line: string) => void;
  nowMs?: () => number;
};

function settledCloneOutcomeOf(job: CloneJob | undefined): CloneWaitOutcome | null {
  if (!job) return { ok: false, error: 'The clone job was cleared.' };
  if (job.state === 'done') return job.path ? { ok: true, path: job.path } : { ok: false, error: 'The clone finished without a folder path.' };
  if (job.state === 'failed') return { ok: false, error: job.error ?? 'The clone failed.' };
  if (job.state === 'cancelled') return { ok: false, error: 'The clone was cancelled.' };
  return null;
}

function findMatchingCloneJob(jobsBySource: ReadonlyMap<string, CloneJob>, source: string): CloneJob | undefined {
  const exact = jobsBySource.get(source);
  if (exact) return exact;
  const parsed = parseRepositorySource(source);
  if (!parsed.ok) return undefined;
  const canonicalName = cloneJobNameOf(parsed.url);
  for (const job of jobsBySource.values()) {
    if (job.name === canonicalName) return job;
    if ((job.state === 'queued' || job.state === 'cloning') && job.repoName === parsed.repoName) return job;
  }
  return undefined;
}

function isExistingDir(folderPath: string): Promise<boolean> {
  return fs.promises.stat(folderPath).then((stat) => stat.isDirectory(), () => false);
}

function observeCloneJob(
  jobsBySource: ReadonlyMap<string, CloneJob>,
  onChange: (listener: () => void) => () => void,
  watchedSource: string,
  signal?: AbortSignal,
): Promise<CloneWaitOutcome> {
  const immediate = settledCloneOutcomeOf(jobsBySource.get(watchedSource));
  if (immediate !== null) return Promise.resolve(immediate);
  return new Promise((resolve) => {
    let settledOutcome: CloneWaitOutcome | null = null;
    const finish = (outcome: CloneWaitOutcome) => {
      if (settledOutcome !== null) return;
      settledOutcome = outcome;
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish({ ok: false, aborted: true });
    const check = () => {
      const outcome = settledCloneOutcomeOf(jobsBySource.get(watchedSource));
      if (outcome !== null) finish(outcome);
    };
    const unsubscribe = onChange(check);
    signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

async function waitForCloneJob(
  jobsBySource: ReadonlyMap<string, CloneJob>,
  start: (sources: readonly string[]) => string | null,
  onChange: (listener: () => void) => () => void,
  source: string,
  signal?: AbortSignal,
): Promise<CloneWaitOutcome> {
  if (signal?.aborted) return { ok: false, aborted: true };
  const existing = findMatchingCloneJob(jobsBySource, source);
  if (existing?.state === 'done' && existing.path && await isExistingDir(existing.path)) {
    return { ok: true, path: existing.path };
  }
  if (signal?.aborted) return { ok: false, aborted: true };
  if (existing?.state === 'queued' || existing?.state === 'cloning') {
    return observeCloneJob(jobsBySource, onChange, existing.source, signal);
  }
  const refusal = start([source]);
  if (refusal !== null) return { ok: false, error: refusal };
  return observeCloneJob(jobsBySource, onChange, source, signal);
}

async function resolveCloneTargetPath(cloneRootFor: () => Promise<string>, source: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const parsed = parseRepositorySource(source);
  if (!parsed.ok) return parsed;
  const cloneRoot = await cloneRootFor();
  return { ok: true, path: path.join(cloneRoot, parsed.repoName) };
}

function createCloneJobs({ cloneRootFor, tokenFor, onCloned, cacheRoot = path.join(glimmervoidHomeDir(), SHARED_REPO_CACHE_DIRNAME), log = console.log, nowMs = clock.nowMs }: CloneJobsOptions) {
  const jobsBySource = new Map<string, CloneJob>();
  const events = new EventEmitter();
  const list = (): RepositoryCloneJob[] => [...jobsBySource.values()].map(({ repoName: _repoName, stop: _stop, isFullHistory: _isFullHistory, ...job }) => job);
  const announce = (): void => { events.emit(CLONE_CHANGE_EVENT); };
  function settle(job: CloneJob, settled: Pick<RepositoryCloneJob, 'state' | 'path' | 'error'>, logLine: string): void {
    Object.assign(job, { progress: '', path: undefined, error: undefined }, settled);
    log(logLine);
    announce();
    startQueued();
  }
  async function cloneOutcomeOf(job: CloneJob): Promise<{ outcome: CloneOutcome; cloneRoot: string | null }> {
    try {
      const cloneRoot = await cloneRootFor();
      if (job.state === 'cloning') { job.path = path.join(cloneRoot, job.repoName); announce(); }
      const outcome = await cloneRepository({ source: job.source, cloneRoot, githubToken: await tokenFor(job.source), watch: { signal: job.stop.signal, onProgress: (progress) => noteProgress(job, progress) }, isFullHistory: job.isFullHistory, cacheRoot });
      return { outcome, cloneRoot };
    } catch (error) {
      return { outcome: { ok: false, error: messageOf(error) }, cloneRoot: null };
    }
  }

  function noteProgress(job: CloneJob, progress: string): void {
    if (progress === '' || progress === job.progress || job.state !== 'cloning') return;
    job.progress = progress;
    announce();
  }

  async function run(job: CloneJob): Promise<void> {
    job.state = 'cloning';
    const startedAtMs = nowMs();
    log(`[clone] started ${job.name}`);
    announce();
    const { outcome, cloneRoot } = await cloneOutcomeOf(job);
    if (job.stop.signal.aborted) {
      settle(job, { state: 'cancelled' }, `[clone] cancelled ${job.name}`);
      return;
    }
    if (!outcome.ok || cloneRoot === null) {
      const error = outcome.ok ? 'the clone folder could not be read' : outcome.error;
      settle(job, { state: 'failed', error }, `[clone] failed ${job.name}: ${error}`);
      return;
    }
    onCloned(cloneRoot);
    settle(job, { state: 'done', path: outcome.path }, `[clone] finished ${job.name} in ${Math.round((nowMs() - startedAtMs) / 1000)} s`);
  }

  function startQueued(): void {
    for (const source of sourcesToStart(list())) {
      const job = jobsBySource.get(source);
      if (job) void run(job);
    }
  }

  function start(sources: readonly string[], options?: { isFullHistory?: boolean }): string | null {
    let firstRefusal: string | null = null;
    for (const source of sources) {
      const runningState = jobsBySource.get(source)?.state;
      if (runningState === 'queued' || runningState === 'cloning') continue;
      const parsed = parseRepositorySource(source);
      if (!parsed.ok) {
        firstRefusal ??= parsed.error;
        continue;
      }
      jobsBySource.delete(source);
      jobsBySource.set(source, { source, name: cloneJobNameOf(parsed.url), repoName: parsed.repoName, state: 'queued', progress: '', stop: new AbortController(), isFullHistory: options?.isFullHistory === true });
    }
    announce();
    startQueued();
    return firstRefusal;
  }

  function cancel(source: string): void {
    const job = jobsBySource.get(source);
    if (job?.state === 'cloning') {
      job.stop.abort();
      return;
    }
    if (job?.state !== 'queued') return;
    job.stop.abort();
    settle(job, { state: 'cancelled' }, `[clone] cancelled ${job.name}`);
  }

  async function forgetMissingFolders(): Promise<void> {
    const doneJobs = [...jobsBySource.values()].filter((job) => job.state === 'done');
    const isFolderThere = await Promise.all(doneJobs.map((job) => fs.promises.access(job.path ?? '').then(() => true, () => false)));
    const goneJobs = doneJobs.filter((job, jobIndex) => !isFolderThere[jobIndex] && jobsBySource.get(job.source) === job && job.state === 'done');
    for (const job of goneJobs) jobsBySource.delete(job.source);
    if (goneJobs.length > 0) announce();
  }

  function onChange(listener: () => void): () => void {
    events.on(CLONE_CHANGE_EVENT, listener);
    return () => { events.off(CLONE_CHANGE_EVENT, listener); };
  }
  return { cancel, forgetMissingFolders, list, onChange, start, targetPathFor: (source: string) => resolveCloneTargetPath(cloneRootFor, source), waitFor: (source: string, signal?: AbortSignal) => waitForCloneJob(jobsBySource, start, onChange, source, signal) };
}

async function ghLoginToken(): Promise<string | null> {
  const result = await runGh(['auth', 'token'], { timeoutMs: GH_TIMEOUT_MS });
  if (!result.ok) return null;
  return result.out.trim() || null;
}

async function resolveGithubCredential({ readToken, userToken }: { readToken: string | null; userToken: () => Promise<string | null> }): Promise<GithubCredential> {
  const loginToken = await ghLoginToken();
  const hasEarlierCredential = loginToken !== null || readToken !== null;
  return chooseGithubCredential({ ghLoginToken: loginToken, readToken, userToken: hasEarlierCredential ? null : await userToken() });
}

type RepoListing = { ok: true; repos: GithubRepo[] } | { ok: false; error: string };

async function listGithubRepos(credential: Exclude<GithubCredential, { kind: 'none' }>): Promise<RepoListing> {
  if (credential.kind === 'connection') return listConnectionRepos(credential.token);
  return listGithubReposAt(GITHUB_USER_REPOS_PATH, GITHUB_USER_REPOS_JQ_FILTER, credential.token);
}

async function mergedListings(listings: readonly (() => Promise<RepoListing>)[]): Promise<RepoListing> {
  const repoLists: GithubRepo[][] = [];
  for (const list of listings) {
    const listed = await list();
    if (!listed.ok) return listed;
    repoLists.push(listed.repos);
  }
  return { ok: true, repos: mergedGithubRepos(repoLists) };
}

function couldNotList(ghError: string): RepoListing {
  return { ok: false, error: `gh api could not list your repositories: ${lastLineOf(ghError)}` };
}

async function listConnectionRepos(userToken: string): Promise<RepoListing> {
  const installations = await runGh(['api', '--paginate', GITHUB_USER_INSTALLATIONS_PATH, '--jq', GITHUB_USER_INSTALLATION_IDS_JQ_FILTER], { timeoutMs: GH_LIST_TIMEOUT_MS, env: { GH_TOKEN: userToken } });
  if (!installations.ok) return couldNotList(installations.err);
  const installationIds = githubInstallationIdsFromLines(installations.out.split('\n').filter(Boolean));
  if (!installationIds) return { ok: false, error: 'GitHub answered the installation list in a shape Glimmervoid does not read' };
  return mergedListings(installationIds.map((installationId) => () => listGithubReposAt(githubUserInstallationReposPath(installationId), GITHUB_INSTALLATION_REPOS_JQ_FILTER, userToken)));
}

async function listGithubReposAt(apiPath: string, jqFilter: string, token: string): Promise<RepoListing> {
  const listed = await runGh(['api', '--paginate', apiPath, '--jq', jqFilter], {
    timeoutMs: GH_LIST_TIMEOUT_MS,
    maxBuffer: GH_LIST_MAX_BUFFER_BYTES,
    env: { GH_TOKEN: token },
  });
  if (!listed.ok) return couldNotList(listed.err);
  const repos = githubReposFromLines(listed.out.split('\n').filter(Boolean).map(parseJsonOrNull));
  if (!repos) return { ok: false, error: 'GitHub answered the repository list in a shape Glimmervoid does not read' };
  return { ok: true, repos };
}

export { createCloneJobs, createRepository, listGithubRepos, removeInterruptedCloneFolders, resolveGithubCredential };
export type { CloneWaitOutcome };
