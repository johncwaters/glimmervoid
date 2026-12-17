import { z } from 'zod';
import { FULL_SHA_RE, GH_SEGMENT } from '../git-text.ts';

const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NODE_ID_RE = /^[A-Za-z0-9_=-]+$/;
const CommitSha = z.string().regex(FULL_SHA_RE);

function repoParts(repo: string): [string, string] | null {
  const parts = repo.split('/');
  if (parts.length !== 2 || !parts.every((part) => GH_SEGMENT.test(part))) return null;
  return [parts[0], parts[1]];
}

function prKey(repoSlug: string, prNumber: number | string): string {
  return `${repoSlug}#${prNumber}`;
}

export { CommitSha, GH_SEGMENT, NODE_ID_RE, REPO_SLUG_RE, prKey, repoParts };
