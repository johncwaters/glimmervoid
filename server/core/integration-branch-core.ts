import path from 'node:path';

interface WorktreeConfigHolder {
  worktree?: { root?: unknown; integrationBranch?: unknown } | null;
}

export function configuredIntegrationBranch(config: WorktreeConfigHolder | null | undefined): string | null {
  const configuredBranch = config?.worktree?.integrationBranch;
  if (typeof configuredBranch !== 'string') return null;
  return configuredBranch || null;
}

export function configuredWorktreeRoot(config: WorktreeConfigHolder | null | undefined, repoPath: string): string {
  const configuredRoot = config?.worktree?.root;
  if (typeof configuredRoot === 'string' && configuredRoot !== '') return configuredRoot;
  return path.join(path.dirname(path.resolve(repoPath)), '.glimmervoid-worktrees');
}

export const DEFAULT_BRANCH_FALLBACKS = ['main', 'master'] as const;

const REMOTE_HEAD_PREFIX = 'origin/';

export function defaultBranchFromRemoteHead(remoteHead: string): string | null {
  if (!remoteHead.startsWith(REMOTE_HEAD_PREFIX)) return null;
  return remoteHead.slice(REMOTE_HEAD_PREFIX.length) || null;
}

export function originTrackingRefProbe(base: string): string[] {
  return ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`];
}

const HYDRATED_HEAD_SHA_PATTERN = /^[0-9a-f]{40,64}$/;

export function hydratedHeadConfigKey(branch: string): string {
  return `branch.${branch}.glimmervoidHydratedHead`;
}

export function hydratedHeadVerifyArgs(rawHydratedSha: string | null): string[] | null {
  if (rawHydratedSha === null || !HYDRATED_HEAD_SHA_PATTERN.test(rawHydratedSha)) return null;
  return ['rev-parse', '--verify', '--quiet', `${rawHydratedSha}^{commit}`];
}

export function unlandedCommitCountArgs({ tip, measuredBase, originBaseRef, hydratedBaseRef }: { tip: string; measuredBase: string; originBaseRef: string | null; hydratedBaseRef: string | null }): string[] {
  const landedRefs = [measuredBase, ...(originBaseRef ? [originBaseRef] : []), ...(hydratedBaseRef ? [hydratedBaseRef] : [])];
  return ['rev-list', '--count', tip, ...landedRefs.map((ref) => `^${ref}`)];
}

interface MarkerBaseDecision {
  base: string | null;
  migrateTo: string | null;
  measureRef: string | null;
}

export interface MarkerProbes {
  detectedDefaultBranch: string | null;
  resolvedMarkerRef: string | null;
  isMarkerRefResolvable: boolean | null;
  isMarkerAbsorbedByDefault: boolean | null;
}

interface MarkerRefCandidate {
  ref: string;
  argv: string[];
}

interface MarkerProbePlan {
  markerRefCandidates: MarkerRefCandidate[];
  absorbedByDefault: (resolvedMarkerRef: string) => string[];
}

export function markerProbeCommands({ marker, detectedDefaultBranch }: { marker: string | null; detectedDefaultBranch: string | null }): MarkerProbePlan | null {
  if (!marker || !detectedDefaultBranch || detectedDefaultBranch === marker) return null;
  const markerRefsNearestFirst = [`refs/heads/${marker}`, `refs/remotes/origin/${marker}`];
  return {
    markerRefCandidates: markerRefsNearestFirst.map((ref) => ({ ref, argv: ['rev-parse', '--verify', '--quiet', ref] })),
    absorbedByDefault: (resolvedMarkerRef: string) => ['merge-base', '--is-ancestor', resolvedMarkerRef, detectedDefaultBranch],
  };
}

export function decideMarkerBase({
  marker,
  fallbackBase,
  configuredIntegrationBranch,
  detectedDefaultBranch,
  resolvedMarkerRef,
  isMarkerRefResolvable,
  isMarkerAbsorbedByDefault,
}: MarkerProbes & {
  marker: string | null;
  fallbackBase?: string | null;
  configuredIntegrationBranch?: string | null;
}): MarkerBaseDecision {
  if (!marker) return { base: configuredIntegrationBranch || fallbackBase || null, migrateTo: null, measureRef: null };
  if (configuredIntegrationBranch) return { base: marker, migrateTo: null, measureRef: null };
  if (!detectedDefaultBranch || detectedDefaultBranch === marker) return { base: marker, migrateTo: null, measureRef: null };
  const isStale = isMarkerRefResolvable === false || isMarkerAbsorbedByDefault === true;
  if (!isStale) return { base: marker, migrateTo: null, measureRef: resolvedMarkerRef };
  return { base: detectedDefaultBranch, migrateTo: detectedDefaultBranch, measureRef: null };
}
