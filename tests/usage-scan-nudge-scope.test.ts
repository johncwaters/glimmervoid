import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageScanner } from '../server/usage/usage-scanner.ts';
import { createLaneLog } from '../server/lanes/lane-log.ts';
import { appendClaudeReply, appendCodexReply } from './helpers/usage-transcripts.ts';

const CODEX_PARENT_ID = '00000000-0000-4000-8000-000000000001';
const CODEX_SUBAGENT_ID = '00000000-0000-4000-8000-000000000002';

test('a nudge reads the nudged Claude project through any link and every Codex day folder but no other project, and the next full pass counts nothing twice', async (testContext) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-nudge-'));
  const scanner = createUsageScanner({ storeFolder: path.join(homeDir, 'usage-scan'), laneLog: createLaneLog(), env: { HOME: homeDir }, homeDir });
  testContext.after(async () => {
    await scanner.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const realClaudeHome = path.join(homeDir, 'dotfiles', 'claude');
  const nudgedProject = path.join(realClaudeHome, 'projects', '-nudged');
  const otherProject = path.join(realClaudeHome, 'projects', '-other');
  const accountHome = path.join(homeDir, 'accounts', 'second');
  const linkedProject = path.join(homeDir, 'elsewhere', '-linked');
  const codexParentDay = path.join(homeDir, '.codex', 'sessions', '2026', '12', '13');
  const codexSubagentDay = path.join(homeDir, '.codex', 'sessions', '2026', '12', '14');
  for (const folder of [nudgedProject, otherProject, accountHome, linkedProject, codexParentDay, codexSubagentDay]) fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(realClaudeHome, path.join(homeDir, '.claude'), 'junction');
  fs.symlinkSync(path.join(homeDir, '.claude', 'projects'), path.join(accountHome, 'projects'), 'junction');
  fs.symlinkSync(linkedProject, path.join(realClaudeHome, 'projects', '-linked'), 'junction');
  const nudgedTranscript = path.join(nudgedProject, 'nudged.jsonl');
  const otherTranscript = path.join(otherProject, 'other.jsonl');
  const codexParentRollout = path.join(codexParentDay, `rollout-2026-12-13T00-00-00-${CODEX_PARENT_ID}.jsonl`);
  const codexSubagentRollout = path.join(codexSubagentDay, `rollout-2026-12-14T00-00-00-${CODEX_SUBAGENT_ID}.jsonl`);
  appendClaudeReply(nudgedTranscript, 'nudged-1');
  appendClaudeReply(otherTranscript, 'other-1');
  appendCodexReply(codexParentRollout, 10);

  assert.equal((await scanner.runPass()).entries, 3);

  appendClaudeReply(path.join(linkedProject, 'linked.jsonl'), 'linked-1');
  assert.equal((await scanner.runPass({ scopeDirs: [path.join(homeDir, '.claude', 'projects', '-linked')] })).newEntries, 1);

  appendClaudeReply(nudgedTranscript, 'nudged-2');
  appendClaudeReply(otherTranscript, 'other-2');
  assert.equal((await scanner.runPass({ scopeDirs: [path.join(accountHome, 'projects', '-nudged')] })).newEntries, 1);

  appendCodexReply(codexSubagentRollout, 10);
  assert.equal((await scanner.runPass({ scopeDirs: [codexParentDay] })).newEntries, 1);

  const fullPass = await scanner.runPass();
  assert.equal(fullPass.newEntries, 1);
  assert.equal(fullPass.entries, 7);
  const { byProject } = (await scanner.buildReport()).ranges.month;
  assert.deepEqual(new Set(byProject.map(({ key: project }) => project)), new Set(['-nudged', '-other', '-linked', codexParentDay, codexSubagentDay]));
});
