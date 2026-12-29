import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubRepoSlugFromRemote } from '../../../shared/git-text.ts';
import { errorMessage } from '../../../shared/text.ts';
import { cloneModeArgs, isPartialCloneUnsupportedError } from '../../core/repository-source-core.ts';
import { SHARED_REPO_CACHE_DIRNAME, findCachedRepoDir } from '../repo-cache.ts';
import { removeFolderTree } from '../../trash-folder.ts';
import { directoryExists } from './workspace-context.ts';
import type { GitExtraOptions, GitResult } from './workspace-context.ts';

type RunGit = (args: string[], cwd: string, extra?: GitExtraOptions) => Promise<GitResult>;

type CloneOptions = { url: string; targetPath: string; timeoutMs: number; isFullHistory?: boolean };
type HydrateOptions = { projectPath: string; timeoutMs: number };
type CloneOutcome = { ok: true } | { ok: false; error: string };
type HydrateOutcome = { ok: true; isHydrated: boolean } | { ok: false; error: string };

function createCloneOps({ run, glimmervoidHome }: { run: RunGit; glimmervoidHome: string }) {
  const cacheRoot = path.join(glimmervoidHome, SHARED_REPO_CACHE_DIRNAME);

  async function referenceDirFor(url: string, isFullHistory: boolean): Promise<string | null> {
    if (isFullHistory) return null;
    const slug = githubRepoSlugFromRemote(url);
    return slug ? findCachedRepoDir(cacheRoot, slug) : null;
  }

  async function runCloneAttempt(repoRoot: string, url: string, targetPath: string, timeoutMs: number, modeArgs: readonly string[]): Promise<GitResult> {
    return run(['-c', `core.hooksPath=${os.devNull}`, 'clone', ...modeArgs, '--', url, targetPath], repoRoot, { timeout: timeoutMs, disableRepoCommands: false });
  }

  async function cloneRepository({ url, targetPath, timeoutMs, isFullHistory = false }: CloneOptions): Promise<CloneOutcome> {
    const repoRoot = path.dirname(targetPath);
    const repoRootError = await fs.promises.mkdir(repoRoot, { recursive: true }).then(() => null, errorMessage);
    if (repoRootError) return { ok: false, error: `cannot create the repo root ${repoRoot}: ${repoRootError}` };
    const existedBefore = await directoryExists(targetPath);
    const referenceDir = await referenceDirFor(url, isFullHistory);
    let cloned = await runCloneAttempt(repoRoot, url, targetPath, timeoutMs, cloneModeArgs({ fullHistory: isFullHistory, referenceDir }));
    if (!cloned.ok && !isFullHistory && isPartialCloneUnsupportedError(cloned.err ?? '')) {
      if (!existedBefore && await directoryExists(targetPath)) await removeFolderTree(targetPath);
      cloned = await runCloneAttempt(repoRoot, url, targetPath, timeoutMs, []);
    }
    if (cloned.ok) return { ok: true };
    const leftover = !existedBefore && await directoryExists(targetPath);
    return { ok: false, error: `${cloned.err || 'git clone failed'}${leftover ? `; git left ${targetPath} behind, remove it before trying again` : ''}` };
  }

  async function hydrateFullHistory({ projectPath, timeoutMs }: HydrateOptions): Promise<HydrateOutcome> {
    const isolated: GitExtraOptions = { disableRepoCommands: true };
    const filterProbe = await run(['config', '--get', '--', 'remote.origin.partialclonefilter'], projectPath, isolated);
    const previousFilter = filterProbe.ok ? filterProbe.out.trim() : '';
    if (!previousFilter) return { ok: true, isHydrated: false };
    const promisorProbe = await run(['config', '--get', '--', 'remote.origin.promisor'], projectPath, isolated);
    const hadPromisor = promisorProbe.ok && promisorProbe.out.trim().length > 0;
    const restoreConfig = async () => {
      if (hadPromisor) await run(['config', '--', 'remote.origin.promisor', promisorProbe.out.trim()], projectPath, isolated);
      await run(['config', '--', 'remote.origin.partialclonefilter', previousFilter], projectPath, isolated);
    };
    const unsetFilter = await run(['config', '--unset', '--', 'remote.origin.partialclonefilter'], projectPath, isolated);
    if (!unsetFilter.ok) return { ok: false, error: unsetFilter.err || 'could not unset remote.origin.partialclonefilter' };
    if (hadPromisor) {
      const unsetPromisor = await run(['config', '--unset', '--', 'remote.origin.promisor'], projectPath, isolated);
      if (!unsetPromisor.ok) {
        await restoreConfig();
        return { ok: false, error: unsetPromisor.err || 'could not unset remote.origin.promisor' };
      }
    }
    const fetched = await run(
      ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always', '-c', 'core.askPass=', '-c', 'core.gitProxy=', 'fetch', '--no-recurse-submodules', '--upload-pack=git-upload-pack', '--refetch', 'origin'],
      projectPath,
      { timeout: timeoutMs, env: { GIT_TERMINAL_PROMPT: '0' }, disableRepoCommands: true },
    );
    if (fetched.ok) return { ok: true, isHydrated: true };
    await restoreConfig();
    return { ok: false, error: fetched.err || 'git fetch --refetch origin failed' };
  }

  return { cloneRepository, hydrateFullHistory };
}

export { createCloneOps };
