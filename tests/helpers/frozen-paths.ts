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

function looseFormOf(repoPathOrPrefix: string): string {
  return repoPathOrPrefix.toLowerCase().replace(/\.[cm]?[jt]sx?$/, '').replaceAll('-', '');
}

export function frozenFeatureOfLoosePath(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): string | null {
  const loosePath = looseFormOf(repoPath);
  for (const [feature, pathPrefixes] of Object.entries(prefixesByFeature)) {
    if (pathPrefixes.some((pathPrefix) => loosePath.startsWith(looseFormOf(pathPrefix)))) return feature;
  }
  return null;
}

export const FROZEN_MESSAGE_CONTRACT_FILES: readonly string[] = [
  'shared/contracts/control/community-messages.ts',
  'shared/contracts/control/github-messages.ts',
  'shared/contracts/control/race-messages.ts',
  'shared/contracts/control/radar-messages.ts',
  'shared/contracts/control/review-messages.ts',
  'shared/contracts/control/wargames-messages.ts',
];
