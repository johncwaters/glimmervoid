import path from 'node:path';
import { z } from 'zod';
import { REPO_NAME_RE } from '../../shared/new-repository-name.ts';
import { REPO_SLUG_RE } from '../../shared/contracts/github-ids.ts';
import { githubRepoKey } from '../../shared/git-text.ts';

type RepositorySource = { ok: true; url: string; repoName: string; isGithubHttps: boolean; isSsh: boolean } | { ok: false; error: string };
type ParsedRepositorySource = Extract<RepositorySource, { ok: true }>;
type RootCheckouts = { root: string; isCheckoutItself: boolean; hasGitCheckout: boolean };
type GithubCredential = { kind: 'gh' | 'token' | 'connection'; token: string } | { kind: 'none' };
type GithubRepo = { fullName: string; cloneUrl: string; isPrivate: boolean; pushedAt: string | null };

const GithubApiRepo = z.object({ full_name: z.string(), clone_url: z.string(), private: z.boolean(), pushed_at: z.string().nullable() });
const GithubApiRepoList = z.array(GithubApiRepo);

const GITHUB_USER_INSTALLATIONS_PATH = 'user/installations?per_page=100';
const GITHUB_USER_INSTALLATION_IDS_JQ_FILTER = '.installations[].id';
const GITHUB_REPO_FIELDS_JQ_FILTER = '{full_name, clone_url, private, pushed_at} | @json';
const GITHUB_USER_REPOS_PATH = 'user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member';
const GITHUB_USER_REPOS_JQ_FILTER = `.[] | ${GITHUB_REPO_FIELDS_JQ_FILTER}`;
const GITHUB_INSTALLATION_REPOS_JQ_FILTER = `.repositories[] | ${GITHUB_REPO_FIELDS_JQ_FILTER}`;
const INSTALLATION_ID_RE = /^[1-9][0-9]*$/;

const REPOSITORY_LOCAL_ENV_NAMES: ReadonlySet<string> = new Set(['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR']);
const DEFAULT_REPO_ROOT_FOLDER = 'glimmervoid';
const SCP_LIKE_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._~/-]+)$/;
const UNSAFE_CHARACTER_RE = /[\s\u0000-\u001f\u007f]/;

const CLONE_SAFETY_ARGS: readonly string[] = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always'];
const PARTIAL_CLONE_UNSUPPORTED_RE = /filtering not recognized by server|does not support filtering|uploadpack\.allowfilter|filter.*not supported/i;

function cloneModeArgs({ fullHistory = false, referenceDir = null }: { fullHistory?: boolean; referenceDir?: string | null } = {}): string[] {
  if (fullHistory) return [];
  const args = ['--filter=blob:none'];
  if (referenceDir) args.push('--reference-if-able', referenceDir, '--dissociate');
  return args;
}

function isPartialCloneUnsupportedError(stderr: string): boolean {
  return PARTIAL_CLONE_UNSUPPORTED_RE.test(stderr);
}

function refusal(text: string): RepositorySource {
  return { ok: false, error: `${text} is not a repository URL: paste an https or ssh clone URL, such as https://github.com/owner/repo, or owner/repo for GitHub` };
}

function repoNameOf(repoPath: string): string | null {
  const segments = repoPath.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  const repoName = (segments.at(-1) ?? '').replace(/\.git$/, '');
  if (!REPO_NAME_RE.test(repoName)) return null;
  return repoName;
}

function sourceFromParts(text: string, url: string, repoPath: string, flags: { isGithubHttps: boolean; isSsh: boolean }): RepositorySource {
  const repoName = repoNameOf(repoPath);
  if (repoName === null) return refusal(text);
  return { ok: true, url, repoName, ...flags };
}

function parseUrlSource(text: string): RepositorySource {
  if (!URL.canParse(text)) return refusal(text);
  const parsed = new URL(text);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return refusal(text);
  if (parsed.password !== '' || parsed.search !== '' || parsed.hash !== '' || parsed.hostname === '') return refusal(text);
  const isSsh = parsed.protocol === 'ssh:';
  if (!isSsh && parsed.username !== '') return refusal(text);
  const repoPath = parsed.pathname.replace(/\/+$/, '');
  return sourceFromParts(text, `${parsed.protocol}//${parsed.username ? `${parsed.username}@` : ''}${parsed.host}${repoPath}`, repoPath, { isGithubHttps: !isSsh && parsed.hostname === 'github.com', isSsh });
}

function parseRepositorySource(rawText: string): RepositorySource {
  const text = rawText.trim();
  if (text === '' || text.startsWith('-') || UNSAFE_CHARACTER_RE.test(text)) return refusal(JSON.stringify(rawText));
  if (REPO_SLUG_RE.test(text)) return sourceFromParts(text, `https://github.com/${text.replace(/\.git$/, '')}`, text, { isGithubHttps: true, isSsh: false });
  const scpLike = SCP_LIKE_RE.exec(text);
  if (scpLike) {
    if (scpLike[3].startsWith('-')) return refusal(text);
    return sourceFromParts(text, text, scpLike[3], { isGithubHttps: false, isSsh: true });
  }
  return parseUrlSource(text);
}

function defaultRepoRootOf(homeDir: string): string {
  return path.join(homeDir, DEFAULT_REPO_ROOT_FOLDER);
}

function cloneRootOf(roots: readonly RootCheckouts[], defaultRoot: string): string {
  const foldersOfCheckouts = roots.filter((root) => !root.isCheckoutItself);
  return foldersOfCheckouts.find((root) => root.hasGitCheckout)?.root ?? foldersOfCheckouts[0]?.root ?? defaultRoot;
}

function githubAuthHeaderOf(token: string): string {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

function cloneEnvOf(source: ParsedRepositorySource, githubToken: string | null, inheritedSshCommand: string | undefined): Record<string, string> {
  if (source.isSsh) return inheritedSshCommand === undefined ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } : {};
  if (!source.isGithubHttps || !githubToken) return {};
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: githubAuthHeaderOf(githubToken) };
}

function githubPushAuthEnv(originUrl: string, githubToken: string | null, baseEnv: Readonly<Record<string, string | undefined>>): Record<string, string> | null {
  const source = parseRepositorySource(originUrl);
  if (!source.ok || !source.isGithubHttps || !githubToken) return null;
  const inherited = Number(baseEnv.GIT_CONFIG_COUNT ?? '0');
  const index = Number.isInteger(inherited) && inherited >= 0 ? inherited : 0;
  return { GIT_CONFIG_COUNT: String(index + 1), [`GIT_CONFIG_KEY_${index}`]: 'http.https://github.com/.extraheader', [`GIT_CONFIG_VALUE_${index}`]: githubAuthHeaderOf(githubToken) };
}

function chooseGithubCredential({ ghLoginToken, readToken, userToken }: { ghLoginToken: string | null; readToken: string | null; userToken: string | null }): GithubCredential {
  if (ghLoginToken) return { kind: 'gh', token: ghLoginToken };
  if (readToken) return { kind: 'token', token: readToken };
  if (userToken) return { kind: 'connection', token: userToken };
  return { kind: 'none' };
}

function githubUserInstallationReposPath(installationId: string): string {
  return `user/installations/${installationId}/repositories?per_page=100`;
}

function githubInstallationIdsFromLines(idLines: readonly string[]): string[] | null {
  return idLines.every((idLine) => INSTALLATION_ID_RE.test(idLine)) ? [...idLines] : null;
}

function githubReposFromLines(apiRepoLines: readonly unknown[]): GithubRepo[] | null {
  const parsed = GithubApiRepoList.safeParse(apiRepoLines);
  if (!parsed.success) return null;
  return parsed.data
    .map((apiRepo) => ({ fullName: apiRepo.full_name, cloneUrl: apiRepo.clone_url, isPrivate: apiRepo.private, pushedAt: apiRepo.pushed_at }))
    .toSorted(byLatestPush);
}

function byLatestPush(first: GithubRepo, second: GithubRepo): number {
  return (second.pushedAt ?? '').localeCompare(first.pushedAt ?? '');
}

function mergedGithubRepos(repoLists: readonly (readonly GithubRepo[])[]): GithubRepo[] {
  const reposByFullName = new Map(repoLists.flat().map((repo) => [githubRepoKey(repo.fullName), repo]));
  return [...reposByFullName.values()].toSorted(byLatestPush);
}

function envOutsideAnyRepository(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_LOCAL_ENV_NAMES.has(name)));
}

export { envOutsideAnyRepository, GITHUB_INSTALLATION_REPOS_JQ_FILTER, GITHUB_USER_INSTALLATIONS_PATH, GITHUB_USER_INSTALLATION_IDS_JQ_FILTER, GITHUB_USER_REPOS_JQ_FILTER, GITHUB_USER_REPOS_PATH, chooseGithubCredential, githubInstallationIdsFromLines, githubReposFromLines, githubUserInstallationReposPath, mergedGithubRepos };
export { CLONE_SAFETY_ARGS, cloneEnvOf, cloneModeArgs, cloneRootOf, defaultRepoRootOf, githubPushAuthEnv, isPartialCloneUnsupportedError, parseRepositorySource };
export type { GithubCredential, GithubRepo, ParsedRepositorySource, RootCheckouts };
