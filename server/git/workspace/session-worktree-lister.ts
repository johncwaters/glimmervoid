import { canonicalizePath } from '../../../shared/canonical-paths.ts';
import { sessionIdFromBranch } from '../../core/branch-gc-core.ts';
import { DEFAULT_BRANCH_FALLBACKS, decideMarkerBase, defaultBranchFromRemoteHead, hydratedHeadConfigKey, hydratedHeadVerifyArgs, markerProbeCommands, originTrackingRefProbe, unlandedCommitCountArgs } from '../../core/integration-branch-core.ts';
import type { MarkerProbes } from '../../core/integration-branch-core.ts';
import { COHERENCE_BOOKKEEPING_PATHSPEC } from '../core/git-changed-paths-core.ts';
import { REPOSITORY_PROBE_ARGS, UNPROBED_MARKER, hasWorkFrom, isRepositoryProbe, markerFrom, markerKey, parseCheckedOutWorktrees } from './workspace-context.ts';
import type { CheckedOutWorktree, GitResult, ResolvedMarkerBase, SessionWorktree, WorktreeArgs } from './workspace-context.ts';

type RecordedBranchLookup = () => (worktreePath: string) => string | null;

function readSyncHydratedBaseRef(run: (args: string[], cwd: string) => GitResult, projectPath: string, branch: string): string | null {
  const rawHydrated = markerFrom(run(['config', '--get', hydratedHeadConfigKey(branch)], projectPath));
  const verifyArgs = hydratedHeadVerifyArgs(rawHydrated);
  if (verifyArgs === null) return null;
  return run(verifyArgs, projectPath).ok ? rawHydrated : null;
}

function createSessionWorktreeLister({ run, listCheckouts, recordedBranchLookup = () => () => null }: {
  run: (args: string[], cwd: string) => GitResult;
  listCheckouts: (projectPath: string) => GitResult;
  recordedBranchLookup?: RecordedBranchLookup;
}) {
  function detectDefaultBranch(projectPath: string): string | null {
    const remoteHead = run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], projectPath);
    const fromRemoteHead = remoteHead.ok ? defaultBranchFromRemoteHead(remoteHead.out) : null;
    if (fromRemoteHead) return fromRemoteHead;
    for (const branch of DEFAULT_BRANCH_FALLBACKS) {
      if (run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectPath).ok) return branch;
    }
    return null;
  }

  function probeMarkerAgainstDefault(projectPath: string, marker: string): MarkerProbes {
    const detectedDefaultBranch = detectDefaultBranch(projectPath);
    const plan = markerProbeCommands({ marker, detectedDefaultBranch });
    if (!plan) return { ...UNPROBED_MARKER, detectedDefaultBranch };
    for (const candidate of plan.markerRefCandidates) {
      if (!run(candidate.argv, projectPath).ok) continue;
      const absorbed = run(plan.absorbedByDefault(candidate.ref), projectPath);
      return { detectedDefaultBranch, resolvedMarkerRef: candidate.ref, isMarkerRefResolvable: true, isMarkerAbsorbedByDefault: absorbed.ok };
    }
    return { ...UNPROBED_MARKER, detectedDefaultBranch, isMarkerRefResolvable: false };
  }

  function migrateMarkerBase(projectPath: string, branch: string, fallbackBase: string | null | undefined, configuredIntegrationBranch: string | null | undefined): ResolvedMarkerBase {
    const marker = markerFrom(run(['config', '--get', markerKey(branch)], projectPath));
    const probes = marker && !configuredIntegrationBranch
      ? probeMarkerAgainstDefault(projectPath, marker)
      : UNPROBED_MARKER;
    const decision = decideMarkerBase({ marker, fallbackBase, configuredIntegrationBranch, ...probes });
    if (!decision.migrateTo) return { base: decision.base, measureRef: decision.measureRef };
    if (!run(['config', markerKey(branch), decision.migrateTo], projectPath).ok) return { base: marker, measureRef: null };
    return { base: decision.base, measureRef: null };
  }

  function doesBranchExist(projectPath: string, branch: string): boolean {
    return run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectPath).ok;
  }

  function describeSessionWorktree({ projectPath, integrationBranch, configuredIntegrationBranch }: WorktreeArgs, { cwd, branch: checkedOutBranch, headSha }: CheckedOutWorktree, sessionBranch: string): Omit<SessionWorktree, 'id'> {
    const isOnSessionBranch = checkedOutBranch === sessionBranch;
    const hasSessionBranch = isOnSessionBranch || doesBranchExist(projectPath, sessionBranch);
    const markerBranch = hasSessionBranch ? sessionBranch : checkedOutBranch ?? sessionBranch;
    const { base, measureRef } = migrateMarkerBase(projectPath, markerBranch, integrationBranch, configuredIntegrationBranch);
    const dirty = run(['--no-optional-locks', 'status', '--porcelain', ...COHERENCE_BOOKKEEPING_PATHSPEC], cwd);
    const originBaseRef = base ? markerFrom(run(originTrackingRefProbe(base), projectPath)) : null;
    const unlandedCommitsOf = (tip: string | null) => (tip && base
      ? run(unlandedCommitCountArgs({ tip, measuredBase: measureRef || base, originBaseRef, hydratedBaseRef: readSyncHydratedBaseRef(run, projectPath, markerBranch) }), projectPath)
      : null);
    const tips = [...(hasSessionBranch ? [sessionBranch] : []), ...(isOnSessionBranch ? [] : [headSha])];
    return {
      cwd, branch: sessionBranch,
      hasWork: tips.some((tip) => hasWorkFrom(dirty, unlandedCommitsOf(tip))),
      integrationBranch: base ?? null,
    };
  }

  return function listSessionWorktrees(worktreeArgs: WorktreeArgs): SessionWorktree[] {
    const { projectPath } = worktreeArgs;
    if (!isRepositoryProbe(run(REPOSITORY_PROBE_ARGS, projectPath))) return [];
    const listed = listCheckouts(projectPath);
    if (!listed.ok) return [];
    const recordedBranchAt = recordedBranchLookup();
    return parseCheckedOutWorktrees(listed.out).flatMap((worktree) => {
      const sessionBranch = recordedBranchAt(canonicalizePath(worktree.cwd)) ?? worktree.branch;
      const id = sessionBranch === null ? null : sessionIdFromBranch(sessionBranch);
      if (sessionBranch === null || id === null) return [];
      return [{ ...describeSessionWorktree(worktreeArgs, worktree, sessionBranch), id }];
    });
  };
}

export { createSessionWorktreeLister };
export type { RecordedBranchLookup };
