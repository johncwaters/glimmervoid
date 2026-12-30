import { isSameDirectoryPath } from '../../../shared/canonical-paths.ts';
import { clock } from '../../../shared/clock.ts';
import { cleanupFailedWorktree } from '../cow-worktree.ts';
import type { CowWorktreeGitOps } from '../cow-worktree.ts';
import { okResult } from './workspace-context.ts';
import type { GitExtraOptions, GitResult, ProjectGitRunner, WorkspaceHandle } from './workspace-context.ts';

type RunGit = (args: string[], cwd: string, extra?: GitExtraOptions) => Promise<GitResult>;
type RunInPlaceReason = { reason: string; error?: string };

const WORKTREE_CHECKOUT_BUDGET_MS = 5 * 60 * 1000;
const UNTRANSLATED_GIT = { env: { LC_ALL: 'C' } };
const PLAIN_FOLDER_ERROR = /not a git repository \(or any|^spawn \S*git\S* ENOENT/m;
const HEAD_NAMES_NO_COMMIT_ERROR = /ambiguous argument 'HEAD'/;

function runWithinCheckoutBudget(run: RunGit, projectPath: string): ProjectGitRunner {
  const deadlineMs = clock.nowMs() + WORKTREE_CHECKOUT_BUDGET_MS;
  return (args, cwd = projectPath) => run(args, cwd, { timeout: Math.max(1, deadlineMs - clock.nowMs()) });
}

function whyNotRepository(probe: GitResult): RunInPlaceReason {
  if (probe.ok || PLAIN_FOLDER_ERROR.test(probe.err ?? '')) return { reason: 'not-git' };
  return { reason: 'probe-failed', error: probe.err };
}

async function whyHeadUnreadable(run: RunGit, projectPath: string, head: GitResult): Promise<RunInPlaceReason> {
  const isUnborn = HEAD_NAMES_NO_COMMIT_ERROR.test(head.err ?? '') && (await run(['symbolic-ref', 'HEAD'], projectPath)).ok;
  return isUnborn ? { reason: 'no-commit' } : { reason: 'probe-failed', error: head.err };
}

async function isCompleteCheckout(run: RunGit, worktreePath: string): Promise<boolean> {
  const topLevel = await run(['rev-parse', '--show-toplevel'], worktreePath);
  if (!topLevel.ok || !isSameDirectoryPath(topLevel.out, worktreePath)) return false;
  const changes = await run(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'], worktreePath);
  return changes.ok && changes.out === '';
}

async function keepCompleteCheckout(run: RunGit, worktreePath: string, added: GitResult, log: Pick<Console, 'warn'>): Promise<GitResult> {
  if (added.ok || added.timedOut || !await isCompleteCheckout(run, worktreePath)) return added;
  log.warn(`[git-workspace] ${worktreePath} is checked out, but git worktree add failed after it, most likely in a post-checkout hook: ${added.err}`);
  return okResult(added.out);
}

async function canBranchHoldWork(run: RunGit, projectPath: string, branch: string): Promise<boolean> {
  const sameNamedBranch = await run(['branch', '--list', branch], projectPath);
  return !sameNamedBranch.ok || sameNamedBranch.out !== '';
}

async function discardFailedCheckout({ projectPath, worktreePath, branch, isBranchKept, gitOps, error }: {
  projectPath: string; worktreePath: string; branch: string; isBranchKept: boolean; gitOps: CowWorktreeGitOps; error: string | undefined;
}): Promise<WorkspaceHandle> {
  await cleanupFailedWorktree({ worktreePath, branch, createBranch: true, gitOps }, isBranchKept);
  return { cwd: projectPath, isGit: false, reason: 'worktree-add-failed', error };
}

export { UNTRANSLATED_GIT, canBranchHoldWork, discardFailedCheckout, keepCompleteCheckout, runWithinCheckoutBudget, whyHeadUnreadable, whyNotRepository };
