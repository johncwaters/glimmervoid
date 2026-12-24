import path from 'node:path';
import { repoParts } from '../../shared/contracts/github-ids.ts';
import { clock } from '../../shared/clock.ts';
import { githubRepoKey, githubRepoSlugFromRemote, remoteMatchesGithubRepo } from '../../shared/git-text.ts';
import { REMOTE_URL_PATTERN } from '../core/agent-api-core.ts';
import { isGitRepositoryFolder, pathExists, projectPathOfRepository, repositoryKeyOfFolder } from '../git/repository-projects.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

const CHECKOUT_DEADLINE_MS = 240_000;
const CLONE_BY_HAND_HINT = 'clone it by hand, then run glimmervoid checkout <absolute path>';

type CheckoutTarget =
  | { kind: 'local'; repo: string }
  | { kind: 'github'; slug: string; name: string; cloneUrl: string }
  | { kind: 'unsupported' };

type CheckoutResolution = { ok: true; repoPath: string } | { ok: false; error: string };

function githubCheckoutTarget(slug: string, cloneUrl: string): CheckoutTarget {
  return { kind: 'github', slug, name: slug.split('/')[1] ?? slug, cloneUrl };
}

function parseCheckoutTarget(repo: string): CheckoutTarget {
  if (path.isAbsolute(repo)) return { kind: 'local', repo };
  const slugFromUrl = githubRepoSlugFromRemote(repo);
  if (slugFromUrl) return githubCheckoutTarget(slugFromUrl, repo.trim());
  if (REMOTE_URL_PATTERN.test(repo)) return { kind: 'unsupported' };
  if (repoParts(repo)) return githubCheckoutTarget(repo, `https://github.com/${repo}.git`);
  return { kind: 'local', repo };
}

function createCheckoutResolver({ config, repoClones }: Pick<AgentApiRuntime, 'config' | 'repoClones'>) {
  const clonesByFolder = createKeyedSerialQueue();

  async function resolveLocalCheckoutRepo(repo: string): Promise<CheckoutResolution> {
    const configuredPaths = path.isAbsolute(repo)
      ? [repo]
      : config.projects.filter((project) => project.name === repo || path.basename(project.path || '') === repo).map((project) => project.path || '');
    for (const candidatePath of configuredPaths) {
      if (await isGitRepositoryFolder(candidatePath)) return { ok: true, repoPath: path.resolve(candidatePath) };
    }
    if (path.isAbsolute(repo)) return { ok: false, error: `${repo} is not a git repository` };
    return { ok: false, error: `no configured project is named ${repo}; pass a project name, an absolute path to a git repository, or a GitHub owner/repo` };
  }

  async function claimRepoRootFolder(folder: string, slug: string, clones: NonNullable<typeof repoClones>): Promise<CheckoutResolution> {
    if (!(await isGitRepositoryFolder(folder))) return { ok: false, error: `${folder} exists but is not a git repository, so ${slug} cannot be cloned there; move it, or ${CLONE_BY_HAND_HINT}` };
    const originUrl = await clones.originUrl({ projectPath: folder });
    if (originUrl !== null && remoteMatchesGithubRepo(originUrl, slug)) return { ok: true, repoPath: folder };
    return { ok: false, error: `${folder} holds ${originUrl ?? 'a repository with no origin'}, not ${slug}; move it, or ${CLONE_BY_HAND_HINT}` };
  }

  async function findOrCloneInRepoRoots(target: Extract<CheckoutTarget, { kind: 'github' }>, repoRoots: string[], cloneFolder: string, deadlineMs: number, clones: NonNullable<typeof repoClones>): Promise<CheckoutResolution> {
    for (const root of repoRoots) {
      const folder = path.join(root, target.name);
      if (await pathExists(folder)) return claimRepoRootFolder(folder, target.slug, clones);
    }
    const remainingMs = deadlineMs - clock.nowMs();
    if (remainingMs <= 0) return { ok: false, error: `another checkout of ${target.slug} used up this request's time and its clone failed; try again, or ${CLONE_BY_HAND_HINT}` };
    const cloned = await clones.cloneRepository({ url: target.cloneUrl, targetPath: cloneFolder, timeoutMs: remainingMs });
    if (!cloned.ok) return { ok: false, error: `cloning ${target.cloneUrl} into ${cloneFolder} failed: ${cloned.error}; ${CLONE_BY_HAND_HINT}` };
    return { ok: true, repoPath: cloneFolder };
  }

  async function resolveGithubCheckoutRepo(target: Extract<CheckoutTarget, { kind: 'github' }>): Promise<CheckoutResolution> {
    if (!repoClones) return { ok: false, error: `this Glimmervoid cannot clone repositories; ${CLONE_BY_HAND_HINT}` };
    const deadlineMs = clock.nowMs() + CHECKOUT_DEADLINE_MS;
    const projectPaths = [...new Set(config.projects.flatMap((project) => (project.path ? [path.resolve(project.path)] : [])))];
    const configuredPath = await projectPathOfRepository(projectPaths, (folder) => repositoryKeyOfFolder(folder, (projectPath) => repoClones.originUrl({ projectPath })), githubRepoKey(target.slug));
    if (configuredPath !== null) return { ok: true, repoPath: configuredPath };
    const repoRoots = (config.repoRoots ?? []).map((root) => path.resolve(root));
    if (repoRoots.length === 0) return { ok: false, error: `${target.slug} is not on this machine and no repo root is set to clone it into; add a folder to repoRoots in Settings, or ${CLONE_BY_HAND_HINT}` };
    const cloneFolder = path.join(repoRoots[0] ?? '', target.name);
    return clonesByFolder.run(cloneFolder.toLowerCase(), () => findOrCloneInRepoRoots(target, repoRoots, cloneFolder, deadlineMs, repoClones));
  }

  function resolveCheckoutRepo(repo: string): Promise<CheckoutResolution> {
    const target = parseCheckoutTarget(repo);
    if (target.kind === 'unsupported') return Promise.resolve({ ok: false, error: `checkout clones GitHub repositories only; ${CLONE_BY_HAND_HINT}` });
    if (target.kind === 'github') return resolveGithubCheckoutRepo(target);
    return resolveLocalCheckoutRepo(target.repo);
  }

  return { resolveCheckoutRepo };
}

type CheckoutResolver = ReturnType<typeof createCheckoutResolver>;

export { createCheckoutResolver };
export type { CheckoutResolver };
