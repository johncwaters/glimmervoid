import '../helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SHIP_PACK_DIRECTORY = path.resolve(import.meta.dirname, '..', '..', 'examples', 'packs', 'ship');
const ONLY_TREE_MOVER = 'skills/landing/lib/tree-move.ts';
const SCANNED_EXTENSIONS = ['.ts', '.mjs', '.js'];
const TREE_WRITING_GIT_ARGV = /\[[^\][]*?"(reset|merge|checkout|switch|read-tree|pull|rebase|restore|stash|apply|cherry-pick|am|clean|revert|rm|mv|checkout-index|worktree)"[^\]]*\]/g;

const ARGV_THAT_CANNOT_OVERWRITE_AN_IGNORED_FILE: Readonly<Record<string, string>> = {
  'skills/landing/lib/git.ts ["rebase", ref]': 'runs only in the fresh detached worktree rebaseInTemporaryWorktree adds, which holds no ignored file',
  'skills/landing/lib/git.ts ["rebase", "--abort"]': 'runs only in the fresh detached worktree rebaseInTemporaryWorktree adds',
  'skills/landing/land.ts ["rebase", "--continue"]': 'runs only in the fresh detached worktree rebaseInTemporaryWorktree adds',
  'skills/landing/lib/git.ts ["worktree", "remove", "--force", worktreePath]': 'removes only the temporary rebase worktree land.ts added',
  'skills/landing/lib/git.ts ["worktree", "add", "--detach", worktreePath, commit]': 'creates a new folder from mktemp',
  'skills/landing/lib/git.ts ["worktree", "list", "--porcelain"]': 'reads only',
  'skills/landing/lib/git.ts ["worktree", "prune"]': 'touches only administrative files of missing worktrees',
  'skills/landing/lib/changelog-merge.ts ["checkout", "--conflict=zdiff3", "--", conflictPath]': 'rewrites a path the index holds as conflicted, so a tracked path, never an ignored file',
};

function isIndexOnly(argv: string): boolean {
  return /^\["reset", "--soft"/.test(argv)
    || /^\["rm", "--cached"/.test(argv)
    || /^\["restore", "--staged"/.test(argv)
    || (/^\["read-tree"/.test(argv) && !argv.includes('"-u"'));
}

function listScannedFiles(): string[] {
  return fs.readdirSync(SHIP_PACK_DIRECTORY, { recursive: true, encoding: 'utf8' })
    .map((relativePath) => relativePath.split(path.sep).join('/'))
    .filter((relativePath) => SCANNED_EXTENSIONS.includes(path.extname(relativePath)))
    .filter((relativePath) => !relativePath.split('/').includes('node_modules'))
    .filter((relativePath) => relativePath !== ONLY_TREE_MOVER)
    .sort();
}

function normalizeArgv(argvText: string): string {
  return argvText.replace(/\s+/g, ' ').replace('[ ', '[').replace(' ]', ']');
}

test('in the Ship pack only skills/landing/lib/tree-move.ts runs git commands that write a checked-out tree', () => {
  const unguardedTreeWrites: string[] = [];
  const usedAllowances = new Set<string>();
  for (const relativePath of listScannedFiles()) {
    const source = fs.readFileSync(path.join(SHIP_PACK_DIRECTORY, relativePath), 'utf8');
    for (const match of source.matchAll(TREE_WRITING_GIT_ARGV)) {
      const argv = normalizeArgv(match[0]);
      if (isIndexOnly(argv)) continue;
      const allowanceKey = `${relativePath} ${argv}`;
      if (allowanceKey in ARGV_THAT_CANNOT_OVERWRITE_AN_IGNORED_FILE) {
        usedAllowances.add(allowanceKey);
        continue;
      }
      unguardedTreeWrites.push(allowanceKey);
    }
  }
  assert.deepEqual(unguardedTreeWrites, [], `move a checked-out tree only through ${ONLY_TREE_MOVER}, which refuses before an ignored file is overwritten`);
  const staleAllowances = Object.keys(ARGV_THAT_CANNOT_OVERWRITE_AN_IGNORED_FILE).filter((allowanceKey) => !usedAllowances.has(allowanceKey));
  assert.deepEqual(staleAllowances, [], 'remove allowances whose git command is gone');
  const treeMoverSource = fs.readFileSync(path.join(SHIP_PACK_DIRECTORY, ONLY_TREE_MOVER), 'utf8');
  assert.doesNotMatch(treeMoverSource, /export\s+(?:async\s+)?function\s+runGitBytes\b|export\s*\{[^}]*\brunGitBytes\b/, `keep runGitBytes private to ${ONLY_TREE_MOVER}, so no other file can hand it a tree-writing argv the scan does not attribute to that file`);
});
