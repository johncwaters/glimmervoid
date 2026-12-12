export const BRANCH_PROMPT_PREFIX = 'You are a branch of the session ';
export const REPO_ROOT_BRANCH_TITLE = 'repo root';

export type BranchAbout = { boxId: string } | { repoPath: string };
export type BranchTarget = { ok: true; boxId: string; title: string } | { ok: false; error: string };
