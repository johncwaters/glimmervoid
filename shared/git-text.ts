const SHORT_SHA_CHARS = 7;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const GH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function shortSha(sha: unknown, { chars = SHORT_SHA_CHARS, validate = false }: { chars?: number; validate?: boolean } = {}): string {
  if (typeof sha !== 'string' || !sha) return '';
  if (!validate) return sha.slice(0, chars);
  const text = sha.trim();
  if (!HEX_SHA_RE.test(text)) return '';
  return text.slice(0, chars).toLowerCase();
}

const DIFF_HEADER_PREFIX = 'diff --git ';

function diffHeaderPathsOf(header: string): { oldPath: string; path: string } | null {
  if (!header.startsWith(DIFF_HEADER_PREFIX)) return null;
  const paths = header.slice(DIFF_HEADER_PREFIX.length);
  const halfLength = (paths.length - 1) / 2;
  const oldSide = paths.slice(0, halfLength);
  const newSide = paths.slice(halfLength + 1);
  const isSamePathOnBothSides = Number.isInteger(halfLength) && paths[halfLength] === ' '
    && oldSide.startsWith('a/') && newSide.startsWith('b/') && oldSide.slice(2) === newSide.slice(2);
  if (isSamePathOnBothSides) return { oldPath: oldSide.slice(2), path: newSide.slice(2) };
  const match = /^a\/(.+?) b\/(.+)$/.exec(paths);
  if (!match) return null;
  return { oldPath: match[1] ?? '', path: match[2] ?? '' };
}

interface RawLoggedCommit {
  sha: string;
  committedAt: number;
  subject: string;
  isSigned: boolean;
}

const RAW_COMMIT_START = /^commit ([0-9a-f]{40,64})\b/;
const RAW_COMMITTER_TIME = /^committer .* (\d+) [+-]\d{4}$/;

function rawLoggedCommitOf(entry: string): RawLoggedCommit | null {
  const sha = RAW_COMMIT_START.exec(entry)?.[1];
  if (!sha) return null;
  const headerEnd = entry.indexOf('\n\n');
  const headerLines = (headerEnd === -1 ? entry : entry.slice(0, headerEnd)).split('\n');
  const messageLines = headerEnd === -1 ? [] : entry.slice(headerEnd + 2).split('\n');
  const committerSeconds = headerLines.map((line) => RAW_COMMITTER_TIME.exec(line)?.[1]).find((seconds) => seconds !== undefined);
  return {
    sha,
    committedAt: Number(committerSeconds ?? 0) * 1000,
    subject: (messageLines[0] ?? '').trim(),
    isSigned: headerLines.some((line) => line.startsWith('gpgsig')),
  };
}

function parseRawCommitLog(rawLog: string): RawLoggedCommit[] {
  const entries: string[][] = [];
  let isInHeader = false;
  for (const line of rawLog.split('\n')) {
    if (!isInHeader && RAW_COMMIT_START.test(line)) {
      entries.push([line]);
      isInHeader = true;
      continue;
    }
    if (line === '') isInHeader = false;
    entries.at(-1)?.push(line);
  }
  return entries.flatMap((lines) => rawLoggedCommitOf(lines.join('\n')) ?? []);
}

const GITHUB_DIRECTORY_ENTRY = '.github';
const CREDENTIAL_LIKE_FILE_NAMES = [/^\.env/i, /\.pem$/i, /^id_rsa/i, /^\.npmrc$/i, /^\.netrc$/i, /^credentials/i, /\.key$/i];

function isGithubDirectoryPath(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  return normalizedPath === GITHUB_DIRECTORY_ENTRY || normalizedPath.startsWith(`${GITHUB_DIRECTORY_ENTRY}/`);
}

function isCredentialLikePath(filePath: string): boolean {
  const fileName = filePath.replace(/\\/g, '/').split('/').at(-1) ?? '';
  return CREDENTIAL_LIKE_FILE_NAMES.some((pattern) => pattern.test(fileName));
}

function githubRepoSlugFromRemote(remoteUrl: string): string | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/?#]+)\/([^/?#]+)\/?$/i.exec(remoteUrl.trim());
  if (!match) return null;
  const owner = match[1];
  const name = match[2]?.replace(/\.git$/i, '');
  if (!owner || !name || !GH_SEGMENT.test(owner) || !GH_SEGMENT.test(name)) return null;
  return `${owner}/${name}`;
}

function githubRepoKey(repo: string): string {
  return repo.toLowerCase();
}

function remoteMatchesGithubRepo(remoteUrl: string, repo: string): boolean {
  const remoteSlug = githubRepoSlugFromRemote(remoteUrl);
  return remoteSlug !== null && githubRepoKey(remoteSlug) === githubRepoKey(repo);
}

export { FULL_SHA_RE, GH_SEGMENT, diffHeaderPathsOf, githubRepoKey, githubRepoSlugFromRemote, isCredentialLikePath, isGithubDirectoryPath, parseRawCommitLog, remoteMatchesGithubRepo, shortSha };
