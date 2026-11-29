import { readTracked } from './tracked-files.ts';

export const FROZEN_PATHS_FILE = 'tests/gates/frozen-paths.json';

export type FrozenPathPrefixesByFeature = Readonly<Record<string, readonly string[]>>;

export function readFrozenPathPrefixesByFeature(): FrozenPathPrefixesByFeature {
  return JSON.parse(readTracked(FROZEN_PATHS_FILE));
}

export function frozenFeatureOfPath(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): string | null {
  for (const [feature, pathPrefixes] of Object.entries(prefixesByFeature)) {
    if (pathPrefixes.some((pathPrefix) => repoPath.startsWith(pathPrefix))) return feature;
  }
  return null;
}
