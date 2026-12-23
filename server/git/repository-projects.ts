import fs from 'node:fs';
import path from 'node:path';

import { githubRepoKey, githubRepoSlugFromRemote } from '../../shared/git-text.ts';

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

export { isGitRepositoryFolder, pathExists, projectPathOfRepository, repositoryKeyOfFolder };
