import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listCodexRepoConversations } from '../session/core/conversation-history.ts';

const ORIGIN_URL = 'https://example.com/acme/app.git';

function writeRollout(root: string, day: string, id: string, cwd: string, repositoryUrl: string, prompt: string, modifiedAt: Date): void {
  const folder = path.join(root, ...day.split('/'));
  fs.mkdirSync(folder, { recursive: true });
  const rolloutPath = path.join(folder, `rollout-${day.replaceAll('/', '-')}T00-00-00-${id}.jsonl`);
  const records = [
    { type: 'session_meta', payload: { id, cwd, git: { branch: 'main', repository_url: repositoryUrl } } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${cwd}` }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
  ];
  fs.writeFileSync(rolloutPath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  fs.utimesSync(rolloutPath, modifiedAt, modifiedAt);
}

test('a codex card lists its repo conversations by last use, including one from a worktree a restart removed', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-history-'));
  try {
    const repoPath = path.join(directory, 'app');
    fs.mkdirSync(repoPath);
    const rolloutRoot = path.join(directory, 'sessions');
    const linkedRolloutRoot = path.join(directory, 'linked-sessions');
    writeRollout(rolloutRoot, '2026/11/01', 'thread-resumed-today', path.join(directory, 'app-removed-worktree'), ORIGIN_URL, 'ship the teaser', new Date('2026-12-12T09:00:00Z'));
    writeRollout(rolloutRoot, '2026/12/11', 'thread-idle', repoPath, '', 'fix the login', new Date('2026-12-11T09:00:00Z'));
    writeRollout(rolloutRoot, '2026/12/12', 'thread-other-repo', path.join(directory, 'other'), 'https://example.com/acme/other.git', 'unrelated', new Date('2026-12-12T10:00:00Z'));
    fs.symlinkSync(rolloutRoot, linkedRolloutRoot);
    const git = async (args: string[]) => (args[0] === 'remote' ? 'https://user:secret-token@example.com/acme/app.git\n' : `worktree ${repoPath}\n`);

    const conversations = await listCodexRepoConversations({
      repoPath,
      rolloutRoots: [rolloutRoot, linkedRolloutRoot],
      git,
      fsMod: fs.promises,
      maxRolloutsRead: 3,
    });

    assert.deepEqual(conversations.map(({ id, title }) => [id, title]), [['thread-resumed-today', 'ship the teaser'], ['thread-idle', 'fix the login']]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
