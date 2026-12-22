import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { conversationResumeRefusal } from '../server/session/conversation-resume.ts';
import { codexRolloutRoots } from '../session/adapters/codex.ts';
import { listCodexRepoConversations } from '../session/core/conversation-history.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';

const ORIGIN_URL = 'https://example.com/acme/app.git';
const RESUMED_THREAD_ID = '01a22e73-44a1-7670-9664-c1e72b020036';
const IDLE_THREAD_ID = '01a22e6b-8ae1-7822-8f58-3e387229f7af';
const OTHER_REPO_THREAD_ID = '01a1f6d1-a7e8-7cf0-bcc6-ba233386e5c3';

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

test('a codex card lists its repo conversations by last use, including one from a worktree a restart removed, and every offered id passes resume lookup', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-history-'));
  const restoreHomes = isolateTranscriptHomes(directory);
  const previousGlimmervoidHome = process.env.GLIMMERVOID_HOME;
  process.env.GLIMMERVOID_HOME = path.join(directory, 'glimmervoid-home');
  try {
    const repoPath = path.join(directory, 'app');
    fs.mkdirSync(repoPath);
    const codexHome = process.env.CODEX_HOME;
    assert.ok(codexHome);
    const rolloutRoot = path.join(codexHome, 'sessions');
    const linkedRolloutRoot = path.join(directory, 'linked-sessions');
    writeRollout(rolloutRoot, '2026/11/01', RESUMED_THREAD_ID, path.join(directory, 'app-removed-worktree'), ORIGIN_URL, 'ship the teaser', new Date('2026-12-12T09:00:00Z'));
    writeRollout(rolloutRoot, '2026/12/11', IDLE_THREAD_ID, repoPath, '', 'fix the login', new Date('2026-12-11T09:00:00Z'));
    writeRollout(rolloutRoot, '2026/12/12', OTHER_REPO_THREAD_ID, path.join(directory, 'other'), 'https://example.com/acme/other.git', 'unrelated', new Date('2026-12-12T10:00:00Z'));
    fs.symlinkSync(rolloutRoot, linkedRolloutRoot);
    const git = async (args: string[]) => (args[0] === 'remote' ? 'https://user:secret-token@example.com/acme/app.git\n' : `worktree ${repoPath}\n`);

    const conversations = await listCodexRepoConversations({
      repoPath,
      rolloutRoots: [...codexRolloutRoots(process.env), linkedRolloutRoot],
      git,
      fsMod: fs.promises,
      maxRolloutsRead: 3,
    });

    assert.deepEqual(conversations.map(({ id, title }) => [id, title]), [[RESUMED_THREAD_ID, 'ship the teaser'], [IDLE_THREAD_ID, 'fix the login']]);
    for (const conversation of conversations) {
      assert.equal(conversationResumeRefusal('codex', conversation.id, [repoPath], []), null);
    }
  } finally {
    if (previousGlimmervoidHome == null) delete process.env.GLIMMERVOID_HOME;
    if (previousGlimmervoidHome != null) process.env.GLIMMERVOID_HOME = previousGlimmervoidHome;
    restoreHomes();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
