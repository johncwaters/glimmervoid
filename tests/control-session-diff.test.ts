import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import type { Session } from '../session/sessions.ts';
import { DEFAULT_HARD_CEILING } from '../server/core/control-send-core.ts';
import { parseUnifiedDiff } from '../shared/unified-diff.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import { plainSession } from './helpers/fake-session.ts';

interface SessionDiffFrame {
  type: string;
  patch: string;
  omittedPaths?: string[];
}

function fileSection(repoPath: string, addedLineCount: number): string {
  const addedLines = Array.from({ length: addedLineCount }, (_, index) => `+line ${index} of ${repoPath}`).join('\n');
  return `diff --git a/${repoPath} b/${repoPath}\nindex 1111111..2222222 100644\n--- a/${repoPath}\n+++ b/${repoPath}\n@@ -0,0 +1,${addedLineCount} @@\n${addedLines}\n`;
}

const FRAME_BUDGET_BYTES = DEFAULT_HARD_CEILING / 2;

async function sessionDiffReply(patch: string): Promise<{ reply: SessionDiffFrame; frameBytes: number }> {
  const session = plainSession('big-diff');
  const diff = { patch, commits: [], contentHashByPath: {}, generatedPaths: [], hasCommits: false, bases: [] };
  Object.assign(session, { getDiff: async () => diff });
  const connection = connectControl<SessionDiffFrame>(createControlServer(controlDeps({ projects: [] }, { sessions: new Map<string, Session>([['big-diff', session]]) })));
  await connection.send({ type: 'request-session-diff', id: 'big-diff' });
  const reply = connection.sent.find((frame) => frame.type === 'session-diff');
  assert.ok(reply, 'session-diff reply sent');
  return { reply, frameBytes: Buffer.byteLength(JSON.stringify(reply)) };
}

test('a session diff over the wire budget stays under it once serialized and lists every changed file', async () => {
  const fileCount = 12000;
  const repoPaths = Array.from({ length: fileCount }, (_, index) => `src/${'nested/'.repeat(8)}file-${index}.ts`);
  const escapedLines = String.fromCharCode(1).repeat(200);
  const patch = repoPaths.map((repoPath, index) => fileSection(repoPath, index % 10 === 0 ? 40 : 2).replaceAll('+line', `+${escapedLines}`)).join('');
  const { reply, frameBytes } = await sessionDiffReply(patch);
  const shownPaths = parseUnifiedDiff(reply.patch).map((file) => file.path);
  const omittedPaths = reply.omittedPaths ?? [];
  assert.ok(frameBytes <= FRAME_BUDGET_BYTES + Buffer.byteLength(JSON.stringify(omittedPaths)), `frame ${frameBytes} bytes`);
  assert.ok(shownPaths.length > 0);
  assert.ok(omittedPaths.length > 0);
  assert.deepEqual([...shownPaths, ...omittedPaths], repoPaths);
});

test('a session diff within the wire budget arrives whole', async () => {
  const patch = fileSection('src/small.ts', 10);
  const { reply } = await sessionDiffReply(patch);
  assert.equal(reply.patch, patch);
  assert.deepEqual(reply.omittedPaths, []);
});
