import type { OwnedPathOwner } from '../../shared/contracts/owned-paths.ts';
import { describeChildWorktree } from '../core/agent-api-core.ts';
import type { AgentReplyOf, ChildWorktree } from '../core/agent-api-core.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';

interface StoredWorktree extends ChildWorktree {
  branch: string;
  projectPath: string;
}

function describeWaitingCloseRefusal(childName: string, worktrees: readonly StoredWorktree[]): string {
  return `${childName} holds work that is not on the integration branch (${worktrees.map(describeChildWorktree).join('; ')}), so it was not closed. It cannot land that work itself until it starts again: take what you need from there, or close it with discard set to end it and throw the work away`;
}

function createWaitingChildClosing({ childRecord, config, sessionWorktrees }: AgentApiRuntime, { quietNewsOf }: ChildChannels) {
  async function worktreesOf(childId: string): Promise<StoredWorktree[]> {
    const owner: OwnedPathOwner = `session:${childId}`;
    const ownedPaths = await sessionWorktrees?.listOwnedPaths(owner) ?? [];
    return ownedPaths.flatMap(({ path: worktreeDir, projectPath, branch }) => (projectPath === null || branch === null ? [] : [{ worktreeDir, projectPath, branch }]));
  }

  async function holdsUnlandedWork(childId: string, { projectPath, worktreeDir: cwd, branch }: StoredWorktree): Promise<boolean> {
    if (sessionWorktrees === null) return false;
    if (await sessionWorktrees.describeWorkspaceMemberWork({ projectPath, cwd, branch }) !== null) return true;
    return sessionWorktrees.hasUnmergedWork({
      projectPath,
      workspace: { cwd, branch, isGit: true },
      integrationBranch: childRecord.projectOf(childId)?.baseBranch ?? null,
      configuredIntegrationBranch: configuredIntegrationBranch(config),
    });
  }

  return async function closeWaitingChild({ childId, childName }: AgentChannel, shouldDiscard: boolean): Promise<AgentReplyOf<'close'>> {
    const worktrees = await worktreesOf(childId);
    if (!shouldDiscard) {
      const holdsWork = await Promise.all(worktrees.map((worktree) => holdsUnlandedWork(childId, worktree)));
      const unlanded = worktrees.filter((_worktree, index) => holdsWork[index]);
      if (unlanded.length > 0) return { status: 409, body: { ok: false, error: describeWaitingCloseRefusal(childName, unlanded) } };
    }
    for (const { projectPath, worktreeDir: cwd, branch } of worktrees) {
      await sessionWorktrees?.discard({ projectPath, workspace: { cwd, branch, isGit: true }, cause: 'session' });
    }
    quietNewsOf(childId);
    childRecord.noteEnding(childId, { cause: 'parent-closed', isSettled: true });
    return { status: 200, body: { ok: true, closed: childId } };
  };
}

export { createWaitingChildClosing };
