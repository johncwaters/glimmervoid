import path from 'node:path';
import { HOME_FOLDER_LABEL } from '../../shared/home-folder-label.ts';

type RepoRootCandidate = { path: string; realPath: string; label: string; gitRepoCount: number };
type RepoRootSuggestion = { path: string; label: string; gitRepoCount: number };

const COMMON_REPO_FOLDER_NAMES: readonly string[] = ['Projects', 'projects', 'code', 'src', 'dev', 'repos', 'git', 'workspace', 'work', 'GitHub', 'Developer', path.join('source', 'repos')];
const MAC_PERMISSION_GATED_FOLDER_NAMES: ReadonlySet<string> = new Set(['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures']);
const FOLDER_NAMES_GATED_ON_MAC: readonly string[] = [path.join('Documents', 'GitHub'), 'Desktop'];

const MAX_REPO_ROOT_SUGGESTIONS = 5;
const MAX_FOLDER_COMPLETIONS = 50;

function commonRepoFolders(homeDir: string, platform: NodeJS.Platform): { path: string; label: string }[] {
  const folderNames = platform === 'darwin' ? COMMON_REPO_FOLDER_NAMES : [...COMMON_REPO_FOLDER_NAMES, ...FOLDER_NAMES_GATED_ON_MAC];
  const foldersInHome = folderNames.map((folderName) => ({ path: path.join(homeDir, folderName), label: path.join('~', folderName) }));
  return [...foldersInHome, { path: homeDir, label: HOME_FOLDER_LABEL }];
}

function canProbeInHome(entry: { name: string; isSymbolicLink(): boolean }, platform: NodeJS.Platform): boolean {
  return platform !== 'darwin' || !(entry.isSymbolicLink() || MAC_PERMISSION_GATED_FOLDER_NAMES.has(entry.name));
}

function rankRepoRootSuggestions(candidates: readonly RepoRootCandidate[], configuredRealPaths: ReadonlySet<string>): RepoRootSuggestion[] {
  const seenRealPaths = new Set<string>();
  const suggestions: RepoRootSuggestion[] = [];
  for (const candidate of candidates) {
    if (candidate.gitRepoCount === 0) continue;
    if (configuredRealPaths.has(candidate.realPath)) continue;
    if (seenRealPaths.has(candidate.realPath)) continue;
    seenRealPaths.add(candidate.realPath);
    suggestions.push({ path: candidate.path, label: candidate.label, gitRepoCount: candidate.gitRepoCount });
  }
  return suggestions
    .sort((left, right) => right.gitRepoCount - left.gitRepoCount)
    .slice(0, MAX_REPO_ROOT_SUGGESTIONS);
}

function resolveFromHome(folderText: string, homeDir: string): string {
  if (folderText === '' || folderText === '~') return homeDir;
  if (folderText.startsWith('~/') || folderText.startsWith(`~${path.sep}`)) return path.join(homeDir, folderText.slice(2));
  if (path.isAbsolute(folderText)) return path.normalize(folderText);
  return path.join(homeDir, folderText);
}

function splitFolderQuery(query: string, homeDir: string): { folder: string; prefix: string } {
  const trimmedQuery = query.trim();
  if (trimmedQuery === '~') return { folder: homeDir, prefix: '' };
  const lastSeparatorIndex = Math.max(trimmedQuery.lastIndexOf('/'), trimmedQuery.lastIndexOf('\\'));
  return { folder: resolveFromHome(trimmedQuery.slice(0, lastSeparatorIndex + 1), homeDir), prefix: trimmedQuery.slice(lastSeparatorIndex + 1) };
}

function pickFolderNames(folderNames: readonly string[], prefix: string): string[] {
  const lowercasePrefix = prefix.toLowerCase();
  const showsHidden = prefix.startsWith('.');
  return folderNames
    .filter((folderName) => showsHidden || !folderName.startsWith('.'))
    .filter((folderName) => folderName.toLowerCase().startsWith(lowercasePrefix))
    .toSorted((first, second) => first.localeCompare(second))
    .slice(0, MAX_FOLDER_COMPLETIONS);
}

export { canProbeInHome, commonRepoFolders, pickFolderNames, rankRepoRootSuggestions, resolveFromHome, splitFolderQuery };
export type { RepoRootCandidate, RepoRootSuggestion };
