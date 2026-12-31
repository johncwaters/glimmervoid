import { WIP_SYNC_WIRE_PROFILE } from '../../../shared/contracts/machines.ts';

const WIP_SYNC_SHA_PATTERN = /^[0-9a-f]{40,64}$/;
const WIP_SYNC_MAX_DIRTY_PATHS = 2000;
const GITLINK_MODE_PREFIX = '160000';
const EXCLUDED_SECRET_BASENAME_SET: ReadonlySet<string> = new Set(WIP_SYNC_WIRE_PROFILE.excludedSecretBasenames);
const REPO_CONFIG_SCOPES: ReadonlySet<string> = new Set(['local', 'worktree']);
const ALLOWED_ORIGIN_URL_PATTERN = /^(?:https?:\/\/|ssh:\/\/|file:\/\/|git@[^:/\s]+:|\/|[A-Za-z]:[\\/])/;

interface ScopedConfigEntry {
  scope: string;
  key: string;
  value: string | null;
}

function parseScopedGitConfig(configListing: string): ScopedConfigEntry[] {
  const fields = configListing.split('\0');
  const entries: ScopedConfigEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const scope = fields[index];
    const keyAndValue = fields[index + 1];
    if (!scope || !keyAndValue) continue;
    const separatorIndex = keyAndValue.indexOf('\n');
    entries.push(separatorIndex === -1
      ? { scope, key: keyAndValue, value: null }
      : { scope, key: keyAndValue.slice(0, separatorIndex), value: keyAndValue.slice(separatorIndex + 1) });
  }
  return entries;
}

export function isSafeOriginUrl(candidateUrl: string): boolean {
  const trimmed = candidateUrl.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-') || trimmed.includes('\0') || trimmed.includes('\n')) return false;
  if (/^[a-z0-9+.-]+::/i.test(trimmed)) return false;
  return ALLOWED_ORIGIN_URL_PATTERN.test(trimmed);
}

export function findUnsafeRepoTransportConfig(configListing: string): string | null {
  for (const entry of parseScopedGitConfig(configListing)) {
    if (!REPO_CONFIG_SCOPES.has(entry.scope)) continue;
    const key = entry.key.toLowerCase();
    const value = (entry.value ?? '').trim();
    if (/^remote\..+\.uploadpack$/.test(key) && value !== '' && value !== 'git-upload-pack') {
      return `repository config overrides ${entry.key}`;
    }
    if (/^remote\..+\.vcs$/.test(key) && value !== '') {
      return `repository config sets ${entry.key}`;
    }
    if (key === 'remote.origin.url' && !isSafeOriginUrl(value)) {
      return 'repository remote.origin.url uses a disallowed transport';
    }
    if (/^url\..+\.(insteadof|pushinsteadof)$/.test(key) && key.includes('::')) {
      return `repository config sets unsafe ${entry.key}`;
    }
  }
  return null;
}

export function repoTransportNeutralizationArgs(configListing: string): string[] {
  const overrides = ['core.askPass=', 'core.gitProxy=', 'protocol.ext.allow=never'];
  const seenKeys = new Set<string>(['protocol.ext.allow']);
  for (const entry of parseScopedGitConfig(configListing)) {
    if (!REPO_CONFIG_SCOPES.has(entry.scope)) continue;
    const key = entry.key.toLowerCase();
    if (/^protocol\..+\.allow$/.test(key) && !seenKeys.has(key)) {
      seenKeys.add(key);
      overrides.push(`${key}=never`);
    }
    if (/^remote\..+\.vcs$/.test(key) && !seenKeys.has(key)) {
      seenKeys.add(key);
      overrides.push(`${key}=`);
    }
  }
  return overrides.flatMap((override) => ['-c', override]);
}

export function isSingleParentMatch(revListParentsOutput: string, commitSha: string, expectedParentSha: string): boolean {
  const tokens = revListParentsOutput.trim().split(/\s+/).filter(Boolean);
  return tokens.length === 2 && tokens[0] === commitSha && tokens[1] === expectedParentSha;
}

export function hasBundleHeaderTerminator(headerBytes: Uint8Array): boolean {
  const headerText = new TextDecoder('utf-8', { fatal: false }).decode(headerBytes);
  return headerText.includes('\n\n');
}

interface ParsedPorcelainWorktree {
  pathsToSync: string[];
  excludedPaths: string[];
  hasSubmoduleIndicator: boolean;
}

function normalizeRelativePath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/');
}

export function isValidSyncSha(candidate: string): boolean {
  return WIP_SYNC_SHA_PATTERN.test(candidate);
}

export function isExcludedWipPath(rawPath: string): boolean {
  const normalized = normalizeRelativePath(rawPath);
  if (normalized === '' || normalized.startsWith('/') || normalized.includes('\0')) return true;
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return true;
  for (const segment of segments) {
    const lowerSegment = segment.toLowerCase();
    if (segment === '.' || segment === '..' || lowerSegment === '.git') return true;
    if (lowerSegment.startsWith(WIP_SYNC_WIRE_PROFILE.excludedEnvPrefix)) return true;
    if (lowerSegment.startsWith(WIP_SYNC_WIRE_PROFILE.excludedSecretPrefix)) return true;
    if (EXCLUDED_SECRET_BASENAME_SET.has(lowerSegment)) return true;
  }
  const basename = segments.at(-1)?.toLowerCase() ?? '';
  return WIP_SYNC_WIRE_PROFILE.excludedSecretExtensions.some((extension) => basename.endsWith(extension));
}

function recordCandidatePath(candidatePath: string, includedSet: Set<string>, excludedSet: Set<string>): void {
  if (candidatePath === '') return;
  if (isExcludedWipPath(candidatePath)) {
    excludedSet.add(candidatePath);
    return;
  }
  includedSet.add(candidatePath);
}

function isRenameOrCopyStatus(indexCode: string, worktreeCode: string): boolean {
  return indexCode === 'R' || indexCode === 'C' || worktreeCode === 'R' || worktreeCode === 'C';
}

function recordPorcelainEntry(
  indexCode: string,
  worktreeCode: string,
  entryPath: string,
  sourcePath: string,
  sets: { includedSet: Set<string>; excludedSet: Set<string> },
): void {
  if (indexCode === 'A' && worktreeCode === 'D') return;
  if (indexCode === 'R' && worktreeCode === 'D') {
    recordCandidatePath(sourcePath, sets.includedSet, sets.excludedSet);
    return;
  }
  recordCandidatePath(entryPath, sets.includedSet, sets.excludedSet);
  if (sourcePath !== '') recordCandidatePath(sourcePath, sets.includedSet, sets.excludedSet);
}

export function parsePorcelainStatusZ(rawOutput: string): ParsedPorcelainWorktree {
  const tokens = rawOutput.split('\0');
  const includedSet = new Set<string>();
  const excludedSet = new Set<string>();
  let hasSubmoduleIndicator = false;
  let tokenIndex = 0;

  while (tokenIndex < tokens.length) {
    const entry = tokens[tokenIndex];
    tokenIndex += 1;
    if (entry === '' || entry.length < 4) continue;
    const indexCode = entry[0];
    const worktreeCode = entry[1];
    const entryPath = entry.slice(3);
    const hasSecondPath = isRenameOrCopyStatus(indexCode, worktreeCode);
    const sourcePath = hasSecondPath ? (tokens[tokenIndex] ?? '') : '';
    if (hasSecondPath) tokenIndex += 1;
    if (entryPath.endsWith('/')) {
      hasSubmoduleIndicator = true;
      continue;
    }
    recordPorcelainEntry(indexCode, worktreeCode, entryPath, sourcePath, { includedSet, excludedSet });
  }

  return { pathsToSync: [...includedSet], excludedPaths: [...excludedSet], hasSubmoduleIndicator };
}

export function rawDiffHasGitlink(rawDiffOutput: string): boolean {
  for (const line of rawDiffOutput.split('\n')) {
    if (!line.startsWith(':')) continue;
    const headerFields = line.slice(1).split(' ');
    const oldMode = headerFields[0] ?? '';
    const newMode = headerFields[1] ?? '';
    if (oldMode === GITLINK_MODE_PREFIX || newMode === GITLINK_MODE_PREFIX) return true;
  }
  return false;
}

export function parseDiffNameListZ(rawOutput: string): string[] {
  return rawOutput.split('\0').filter((entry) => entry.length > 0);
}

export function hasValidGitBundleHeader(headerBytes: Uint8Array): boolean {
  const headerText = new TextDecoder('utf-8', { fatal: false }).decode(headerBytes);
  return WIP_SYNC_WIRE_PROFILE.acceptedBundleHeaders.some((prefix) => headerText.startsWith(prefix));
}

export function parseBundleAdvertisedRefs(headerBytes: Uint8Array): { ok: true; refs: ReadonlyMap<string, string> } | { ok: false; reason: string } {
  const headerText = new TextDecoder('utf-8', { fatal: false }).decode(headerBytes);
  const refByName = new Map<string, string>();
  const lines = headerText.split('\n');
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line === '') return { ok: true, refs: refByName };
    if (line.startsWith('-') || line.startsWith('@')) continue;
    const spaceAt = line.indexOf(' ');
    if (spaceAt <= 0) continue;
    const sha = line.slice(0, spaceAt);
    const refName = line.slice(spaceAt + 1);
    if (!isValidSyncSha(sha) || refName.length === 0) return { ok: false, reason: 'bundle advertises a malformed ref line' };
    if (refByName.has(refName)) return { ok: false, reason: `bundle advertises duplicate ref "${refName}"` };
    refByName.set(refName, sha);
  }
  return { ok: false, reason: 'bundle header is missing its terminating blank line' };
}

export function wipSyncRefNames(childId: string): { headRef: string; dirtyRef: string; refPrefix: string } {
  const refPrefix = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${childId}`;
  return {
    headRef: `${refPrefix}/${WIP_SYNC_WIRE_PROFILE.headSuffix}`,
    dirtyRef: `${refPrefix}/${WIP_SYNC_WIRE_PROFILE.dirtySuffix}`,
    refPrefix,
  };
}

export function formatWipSkippedNote(childName: string, reason: string): string {
  return `local commits and uncommitted edits were not synced to ${childName} (${reason}), so ${childName} starts from origin`;
}

export function formatWipExcludedSecretNote(childName: string, excludedCount: number): string {
  return `${excludedCount} secret or .env ${excludedCount === 1 ? 'file was' : 'files were'} intentionally excluded from WIP sync to ${childName}`;
}

export { WIP_SYNC_MAX_DIRTY_PATHS };
