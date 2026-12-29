import fs from 'node:fs';
import path from 'node:path';

import { GithubRepositoryKey } from '../../shared/contracts/machines.ts';
import { githubRepoKey, githubRepoSlugFromRemote } from '../../shared/git-text.ts';
import { runCommandSafely } from '../child-process-safe.ts';
import { runGit } from './git-exec.ts';

const GITDIR_LINE = /^gitdir:\s*(.+?)\s*$/m;
const HEAD_REF_LINE = /^ref:\s*(\S+)/;
const REMOTE_ORIGIN_SECTION = /^\s*\[[rR][eE][mM][oO][tT][eE]\s+"origin"\]\s*(?:[#;].*)?$/;
const GIT_CONFIG_SECTION = /^\s*\[/;
const GIT_CONFIG_INCLUDE = /^\s*\[include(?:if)?[\s\]]/im;
const GIT_CONFIG_URL = /^\s*url\s*=\s*(.+?)\s*$/i;
const PLAIN_URL_VALUE = /^[^\s"'#;]+$/;
const HEAD_CHECK_TIMEOUT_MS = 5000;
const HEAD_CHECK_OUTPUT_LIMIT_BYTES = 4096;

function pathExists(candidatePath: string): Promise<boolean> {
  return fs.promises.stat(candidatePath).then(() => true, () => false);
}

async function isGitRepositoryFolder(folder: string): Promise<boolean> {
  if (await pathExists(path.join(folder, '.git'))) return true;
  const bareLayout = await Promise.all(['HEAD', 'objects', 'refs'].map((entry) => pathExists(path.join(folder, entry))));
  return bareLayout.every(Boolean);
}

async function repositoryKeyOfFolder(folder: string, readOriginUrl: (folder: string) => Promise<string | null>): Promise<string | null> {
  if (!(await isGitRepositoryFolder(folder))) return null;
  const slug = githubRepoSlugFromRemote(await readOriginUrl(folder) ?? '');
  return slug === null ? null : githubRepoKey(slug);
}

async function projectPathOfRepository(projectPaths: readonly string[], repositoryKeyOf: (projectPath: string) => Promise<string | null>, repositoryKey: string): Promise<string | null> {
  for (const projectPath of projectPaths) {
    if (await repositoryKeyOf(projectPath) === repositoryKey) return projectPath;
  }
  return null;
}

async function gitDirectoryOf(projectPath: string): Promise<string | undefined> {
  const gitEntry = path.join(projectPath, '.git');
  const gitEntryStat = await fs.promises.stat(gitEntry);
  if (gitEntryStat.isDirectory()) return gitEntry;
  const linkedGitDir = GITDIR_LINE.exec(await fs.promises.readFile(gitEntry, 'utf8'))?.[1];
  return linkedGitDir ? path.resolve(projectPath, linkedGitDir) : undefined;
}

async function commonDirectoryOf(gitDirectory: string): Promise<string> {
  const commonDirectoryText = await fs.promises.readFile(path.join(gitDirectory, 'commondir'), 'utf8').catch(() => '');
  return commonDirectoryText.trim() ? path.resolve(gitDirectory, commonDirectoryText.trim()) : gitDirectory;
}

async function hasLooseOrPackedHeadRef(gitDirectory: string, commonDirectory: string): Promise<boolean> {
  const headRef = HEAD_REF_LINE.exec(await fs.promises.readFile(path.join(gitDirectory, 'HEAD'), 'utf8'))?.[1];
  if (!headRef) return true;
  if (await pathExists(path.join(commonDirectory, headRef))) return true;
  const packedRefs = await fs.promises.readFile(path.join(commonDirectory, 'packed-refs'), 'utf8').catch(() => '');
  return packedRefs.split('\n').some((line) => line.endsWith(` ${headRef}`));
}

async function hasHeadCommit(projectPath: string, gitDirectory: string, commonDirectory: string): Promise<boolean> {
  if (await hasLooseOrPackedHeadRef(gitDirectory, commonDirectory).catch(() => false)) return true;
  const headCheck = await runCommandSafely('git', ['-C', projectPath, 'rev-parse', '--verify', '-q', 'HEAD'], { cwd: projectPath, env: process.env, timeoutMs: HEAD_CHECK_TIMEOUT_MS, maxBufferBytes: HEAD_CHECK_OUTPUT_LIMIT_BYTES });
  return headCheck.ok;
}

function parseOriginUrlFromConfig(configText: string): { kind: 'plain'; url: string } | { kind: 'none' } | { kind: 'complex' } {
  if (GIT_CONFIG_INCLUDE.test(configText)) return { kind: 'complex' };
  let inOrigin = false;
  let foundUrl: string | null = null;
  for (const line of configText.split(/\r?\n/)) {
    if (GIT_CONFIG_SECTION.test(line)) {
      inOrigin = REMOTE_ORIGIN_SECTION.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = GIT_CONFIG_URL.exec(line);
    if (!match) continue;
    const value = match[1] ?? '';
    if (!PLAIN_URL_VALUE.test(value) || foundUrl !== null) return { kind: 'complex' };
    foundUrl = value;
  }
  return foundUrl === null ? { kind: 'none' } : { kind: 'plain', url: foundUrl };
}

function validatedRepositoryKeyFromRemote(remoteUrl: string): string | undefined {
  const slug = githubRepoSlugFromRemote(remoteUrl);
  if (slug === null) return undefined;
  return GithubRepositoryKey.safeParse(githubRepoKey(slug)).data;
}

async function readScannedRepositoryKey(projectPath: string, commonDirectory: string): Promise<string | undefined> {
  const configText = await fs.promises.readFile(path.join(commonDirectory, 'config'), 'utf8').catch(() => '');
  const parsed = parseOriginUrlFromConfig(configText);
  if (parsed.kind === 'none') return undefined;
  if (parsed.kind === 'plain') {
    const directKey = validatedRepositoryKeyFromRemote(parsed.url);
    if (directKey !== undefined) return directKey;
  }
  const remote = await runGit(['remote', 'get-url', 'origin'], { cwd: projectPath, timeoutMs: HEAD_CHECK_TIMEOUT_MS, maxBuffer: HEAD_CHECK_OUTPUT_LIMIT_BYTES });
  if (!remote.ok) return undefined;
  return validatedRepositoryKeyFromRemote(remote.out);
}

async function projectGitFacts(projectPath: string): Promise<{ isGit: boolean; hasCommits?: boolean; lastActivityMs?: number; repositoryKey?: string }> {
  try {
    const gitDirectory = await gitDirectoryOf(projectPath);
    if (!gitDirectory) return { isGit: false };
    const commonDirectory = await commonDirectoryOf(gitDirectory);
    const [hasCommits, gitDirectoryStat, repositoryKey] = await Promise.all([
      hasHeadCommit(projectPath, gitDirectory, commonDirectory),
      fs.promises.stat(gitDirectory),
      readScannedRepositoryKey(projectPath, commonDirectory),
    ]);
    return {
      isGit: true,
      hasCommits,
      lastActivityMs: gitDirectoryStat.mtimeMs,
      ...(repositoryKey === undefined ? {} : { repositoryKey }),
    };
  } catch {
    return { isGit: false };
  }
}

export { isGitRepositoryFolder, pathExists, projectGitFacts, projectPathOfRepository, repositoryKeyOfFolder };
