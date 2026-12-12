const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GIT_SUFFIX_RE = /\.git$/i;
const MAX_REPO_NAME_LENGTH = 100;

function newRepoNameProblem(repoName: string): string | null {
  if (repoName.length <= MAX_REPO_NAME_LENGTH && REPO_NAME_RE.test(repoName) && !GIT_SUFFIX_RE.test(repoName)) return null;
  return 'Letters, numbers, . _ - only, letter or number first';
}

export { REPO_NAME_RE, newRepoNameProblem };
