import { GithubRepositoryKey } from '../../shared/contracts/machines.ts';
import type { HomeRepository } from '../../shared/contracts/machines.ts';
import { isRecord } from '../../shared/coerce.ts';
import { errorMessage } from '../../shared/text.ts';
import { runGit } from '../git/git-exec.ts';
import { repositoryKeyOfFolder } from '../git/repository-projects.ts';

const GIT_NO_SUCH_REMOTE_EXIT_CODE = 2;
const ORIGIN_READS_MAX = 3;

async function readOriginUrl(projectPath: string): Promise<string | null> {
  const remote = await runGit(['remote', 'get-url', 'origin'], { cwd: projectPath });
  if (remote.ok) return remote.out;
  if (isRecord(remote.error) && remote.error.code === GIT_NO_SUCH_REMOTE_EXIT_CODE) return null;
  throw new Error(remote.err);
}

function createRepositoryKeys(onKeyRead: (projectPath: string) => void) {
  const keyByProjectPath = new Map<string, string | null>();
  const failedReadCountByProjectPath = new Map<string, number>();
  const readByProjectPath = new Map<string, Promise<string | null>>();
  let latestRead: Promise<unknown> = Promise.resolve();

  async function readAfter(earlierRead: Promise<unknown>, projectPath: string): Promise<string | null> {
    await earlierRead;
    try {
      const repositoryKey = GithubRepositoryKey.safeParse(await repositoryKeyOfFolder(projectPath, readOriginUrl)).data ?? null;
      keyByProjectPath.set(projectPath, repositoryKey);
      if (repositoryKey !== null) onKeyRead(projectPath);
      return repositoryKey;
    } catch (error) {
      const failedReadCount = (failedReadCountByProjectPath.get(projectPath) ?? 0) + 1;
      failedReadCountByProjectPath.set(projectPath, failedReadCount);
      if (failedReadCount < ORIGIN_READS_MAX) readByProjectPath.delete(projectPath);
      console.warn(`[machines] the origin of a project could not be read: ${errorMessage(error)}`);
      return null;
    }
  }

  function read(projectPath: string): Promise<string | null> {
    const startedRead = readByProjectPath.get(projectPath) ?? readAfter(latestRead, projectPath);
    if (!readByProjectPath.has(projectPath)) latestRead = startedRead;
    readByProjectPath.set(projectPath, startedRead);
    return startedRead;
  }

  return {
    keyOf: (projectPath: string): string | null => {
      if (!readByProjectPath.has(projectPath)) latestRead = read(projectPath);
      return keyByProjectPath.get(projectPath) ?? null;
    },
    repositoriesOf: async (projectPaths: readonly string[]): Promise<HomeRepository[]> => {
      const uniquePaths = [...new Set(projectPaths)];
      const keys = await Promise.all(uniquePaths.map(read));
      const repositories: HomeRepository[] = [];
      for (const [index, projectPath] of uniquePaths.entries()) {
        const repositoryKey = keys[index] ?? null;
        if (repositoryKey !== null) repositories.push({ path: projectPath, repositoryKey });
      }
      return repositories;
    },
  };
}

export { createRepositoryKeys };
