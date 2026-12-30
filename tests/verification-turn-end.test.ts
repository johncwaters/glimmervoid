import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createVerificationWiring } from '../server/verification/verification-wiring.ts';
import { clock } from '../shared/clock.ts';
import { SECRET_MASK } from '../shared/secret-patterns.ts';
import { PANEL_MIN_CHANGED_LINES, VERIFICATION_OUTPUT_TAIL_BYTES, VerificationRun, VerificationSettings } from '../shared/contracts/verification.ts';
import { waitFor } from './helpers/wait-for.ts';

const VERIFICATION_RUN_DEADLINE_MS = 15_000;

function waitForFinishedRun(broadcastRuns: readonly VerificationRun[], afterCount: number, label: string): Promise<void> {
  return waitFor(
    () => broadcastRuns.length > afterCount && broadcastRuns.at(-1)?.status !== 'running',
    label,
    VERIFICATION_RUN_DEADLINE_MS,
  );
}

function git(repoPath: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repoPath }).toString().trim();
}

function writeFiles(repoPath: string, contentByPath: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(contentByPath)) {
    fs.mkdirSync(path.dirname(path.join(repoPath, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(repoPath, relativePath), content);
  }
}

test('a turn end below the panel line threshold shows no panel until the session diff passes it, whatever the integration branch or an earlier check did, and check runs the done commands on demand', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-changed-lines-'));
  context.after(() => fs.rmSync(repoPath, { recursive: true, force: true }));
  git(repoPath, ['init', '--quiet']);
  writeFiles(repoPath, { 'README.md': 'base\n' });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'base']);
  const baseSha = git(repoPath, ['rev-parse', 'HEAD']);
  const sessionBranch = git(repoPath, ['branch', '--show-current']);
  git(repoPath, ['checkout', '--quiet', '-b', 'integration']);
  writeFiles(repoPath, { 'landed.md': Array.from({ length: 30 }, (_, lineIndex) => `landed by another session ${lineIndex}`).join('\n') });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'landed elsewhere']);
  git(repoPath, ['checkout', '--quiet', sessionBranch]);
  const broadcastRuns: VerificationRun[] = [];
  let onTurnEnd = () => {};
  let treeNumber = 0;
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'node', command: 'node --version' }] } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: (message) => { if (message.type === 'verification-run') broadcastRuns.push(VerificationRun.parse(message.run)); },
    logger: console,
  });
  verification.attachSession({
    id: 'changed-lines',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [{ text: 'node runs', command: 'node --version' }],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    on: (_event, listener) => { onTurnEnd = listener; },
    worktreeLifecycle: {
      computeGateTree: async () => ({ sig: `tree-${++treeNumber}`, dirty: true, headSha: baseSha }),
      snapshot: () => ({ baseSha, effectiveBase: 'integration' }),
      setMergeGate: () => {},
    },
  });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  writeFiles(repoPath, { 'README.md': 'base\nsmall\n' });
  const earlyCheck = await verification.checkNow('changed-lines', 10_000);
  assert.deepEqual(earlyCheck.ok ? earlyCheck.run?.checks.map((check) => `${check.id} ${check.status}`) : [], ['node pass', 'agent-done-1 pass']);
  onTurnEnd();
  await sleep(1000);
  assert.equal(broadcastRuns.length, 0, 'a small diff shows no panel, even after a check and with the integration branch moved on');
  writeFiles(repoPath, { 'README.md': Array.from({ length: PANEL_MIN_CHANGED_LINES + 1 }, (_, lineIndex) => `line ${lineIndex}`).join('\n') });
  const runsBeforeThresholdTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeThresholdTurn, 'verification run after diff passed panel line threshold');
  assert.deepEqual(broadcastRuns.at(-1)?.checks.map((check) => `${check.id} ${check.status}`), ['node pass', 'agent-done-1 pass']);
  const checked = await verification.checkNow('changed-lines', 10_000);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.ok ? checked.run?.checks.map((check) => `${check.id} ${check.status}`) : [], ['node pass', 'agent-done-1 pass']);
  assert.deepEqual(await verification.checkNow('not-attached', 10_000), { ok: false, reason: 'this session has no worktree of its own, so there is nothing to check' });
});

test('the newest turn end decides the verdict: an unreadable tree shows skipped checks, a slower earlier run never overwrites it, and a readable turn shows its run again', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-unread-tree-'));
  context.after(() => fs.rmSync(repoPath, { recursive: true, force: true }));
  const slowDonePath = path.join(repoPath, 'slow-done');
  fs.writeFileSync(path.join(repoPath, 'slow.js'), `const fs = require('node:fs'); setTimeout(() => { fs.writeFileSync(${JSON.stringify(slowDonePath)}, 'done'); process.exit(1); }, 1500);\n`);
  const broadcastRuns: VerificationRun[] = [];
  const gateTrees = [{ sig: 'turn-1', dirty: true, headSha: 'unused' }, null, { sig: 'turn-1', dirty: true, headSha: 'unused' }];
  let onTurnEnd = () => {};
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'slow', command: 'node slow.js' }] } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: (message) => { if (message.type === 'verification-run') broadcastRuns.push(VerificationRun.parse(message.run)); },
    logger: console,
  });
  verification.attachSession({
    id: 'unread-tree',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    on: (_event, listener) => { onTurnEnd = listener; },
    worktreeLifecycle: {
      computeGateTree: async () => gateTrees.shift() ?? null,
      snapshot: () => ({ baseSha: null, effectiveBase: null }),
      setMergeGate: () => {},
    },
  });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const shownVerdict = () => broadcastRuns.at(-1)?.checks.map((check) => check.status);

  onTurnEnd();
  await waitFor(() => broadcastRuns.some((run) => run.status === 'running'), 'slow verification run started', VERIFICATION_RUN_DEADLINE_MS);
  const runsBeforeUnreadTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeUnreadTurn, 'skipped verdict for unreadable tree');
  await waitFor(() => fs.existsSync(slowDonePath), 'slow check process exited', VERIFICATION_RUN_DEADLINE_MS);
  await sleep(100);
  assert.deepEqual(shownVerdict(), ['skipped'], 'the earlier turn run finishing late does not replace the newer skipped verdict');
  assert.deepEqual(verification.latestRun('unread-tree')?.checks.map((check) => check.status), ['skipped'], 'a reopened panel gets the verdict last shown');
  const runsBeforeReadableTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeReadableTurn, 'cached fail verdict on readable turn');
  assert.deepEqual(shownVerdict(), ['fail'], 'a readable turn end on the same tree shows its cached run again');
});

test('an agent command runs at turn end with no operator step, reruns when changed, refuses a risky command however it arrived, and never fails the repo checks or takes a repo check id', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-agent-commands-'));
  context.after(() => fs.rmSync(repoPath, { recursive: true, force: true }));
  git(repoPath, ['init', '--quiet']);
  writeFiles(repoPath, { 'README.md': 'base\n' });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'base']);
  const broadcastRuns: VerificationRun[] = [];
  let onTurnEnd = () => {};
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'node', command: 'node --version' }], gate: { enabled: true } } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: (message) => { if (message.type === 'verification-run') broadcastRuns.push(VerificationRun.parse(message.run)); },
    logger: console,
  });
  assert.throws(() => VerificationSettings.parse({ checks: [{ id: 'agent-done-1', command: 'node --version' }] }));
  const session = {
    id: 'agent-commands',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [{ text: 'node runs', command: 'node --version' }],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    on: (_event: 'post-turn-check', listener: () => void) => { onTurnEnd = listener; },
    worktreeLifecycle: {
      computeGateTree: async () => ({ sig: 'tree', dirty: false, headSha: 'unused' }),
      snapshot: () => ({ baseSha: null, effectiveBase: null }),
      setMergeGate: () => {},
    },
  };
  verification.attachSession(session);
  const shownAgentChecks = () => broadcastRuns.at(-1)?.checks.map((check) => `${check.doneLineText ?? check.id} ${check.status}`);

  const runsBeforeFirstAgentTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeFirstAgentTurn, 'first agent done-line verification run');
  assert.deepEqual(shownAgentChecks(), ['node pass', 'node runs pass'], 'a done row carries its done line text');
  session.agentDoneLines = [{ text: 'node fails', command: 'node --check missing-entry.js' }];
  const runsBeforeFailingAgentTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeFailingAgentTurn, 'failing agent done-line verification run');
  assert.deepEqual(shownAgentChecks(), ['node pass', 'node fails fail'], 'each done row names its own line, not the line before it');
  assert.equal(broadcastRuns.at(-1)?.status, 'passed', 'a failing agent command leaves the repo checks passed');
  session.agentDoneLines = [{ text: 'restored from a saved session', command: 'git reset --hard HEAD' }];
  const runsBeforeRefusedAgentTurn = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeRefusedAgentTurn, 'refused agent done-line verification run');
  const refusedCheck = broadcastRuns.at(-1)?.checks.find((check) => check.id === 'agent-done-1');
  assert.equal(refusedCheck?.status, 'fail');
  assert.match(refusedCheck?.outputTail ?? '', /Sane YOLO refused to run it/);
});

test('session check and turn end rerun a done line under an unchanged tree and command, so a done line that reads outside state reports its current result, while repo checks reuse theirs', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-fresh-done-'));
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-fresh-done-probe-'));
  context.after(() => { fs.rmSync(repoPath, { recursive: true, force: true }); fs.rmSync(probeDir, { recursive: true, force: true }); });
  git(repoPath, ['init', '--quiet']);
  writeFiles(repoPath, { 'README.md': 'base\n' });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'base']);
  const headSha = git(repoPath, ['rev-parse', 'HEAD']);
  writeFiles(repoPath, { 'README.md': Array.from({ length: PANEL_MIN_CHANGED_LINES + 1 }, (_, lineIndex) => `line ${lineIndex}`).join('\n') });
  const mergedFlag = path.join(probeDir, 'merged');
  const repoCheckRuns = path.join(probeDir, 'repo-check-runs');
  writeFiles(probeDir, {
    'probe.mjs': `import fs from 'node:fs';\nif (!fs.existsSync(${JSON.stringify(mergedFlag)})) { console.log('error: {"mergedAt":null}'); process.exit(1); }\n`,
    'repo-check.mjs': `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(repoCheckRuns)}, 'x');\n`,
  });
  const broadcastRuns: VerificationRun[] = [];
  let onTurnEnd = () => {};
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'repo', command: `node ${path.join(probeDir, 'repo-check.mjs')}` }] } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: (message) => { if (message.type === 'verification-run') broadcastRuns.push(VerificationRun.parse(message.run)); },
    logger: console,
  });
  verification.attachSession({
    id: 'fresh-done',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [{ text: 'the pull request merged', command: `node ${path.join(probeDir, 'probe.mjs')}` }],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    on: (_event, listener) => { onTurnEnd = listener; },
    worktreeLifecycle: {
      computeGateTree: async () => ({ sig: 'unchanged-tree', dirty: false, headSha }),
      snapshot: () => ({ baseSha: headSha, effectiveBase: null }),
      setMergeGate: () => {},
    },
  });
  const statusesOf = (outcome: Awaited<ReturnType<typeof verification.checkNow>>) => (outcome.ok ? outcome.run?.checks.map((check) => `${check.id} ${check.status}`) : []);
  const repoCheckRunCount = () => fs.readFileSync(repoCheckRuns, 'utf8').length;

  assert.deepEqual(statusesOf(await verification.checkNow('fresh-done', 10_000)), ['repo pass', 'agent-done-1 fail']);
  assert.deepEqual(statusesOf(await verification.checkNow('fresh-done', 10_000)), ['repo pass', 'agent-done-1 fail']);
  fs.writeFileSync(mergedFlag, '');
  assert.deepEqual(statusesOf(await verification.checkNow('fresh-done', 10_000)), ['repo pass', 'agent-done-1 pass'], 'a check after the outside state changed reruns the done line under the same tree and command');
  fs.rmSync(mergedFlag);
  const runsBeforeTurnEnd = broadcastRuns.length;
  onTurnEnd();
  await waitForFinishedRun(broadcastRuns, runsBeforeTurnEnd, 'turn-end run under an unchanged tree');
  assert.deepEqual(broadcastRuns.at(-1)?.checks.map((check) => `${check.id} ${check.status}`), ['repo pass', 'agent-done-1 fail'], 'a turn end reruns the done line too');
  assert.equal(repoCheckRunCount(), 1, 'the repo check ran once and every later run under the same tree reused it');
  fs.writeFileSync(mergedFlag, '');
  writeFiles(probeDir, { 'probe.mjs': `await new Promise((resolve) => setTimeout(resolve, 700));\n` });
  const runsBeforeSlowCheck = broadcastRuns.length;
  assert.deepEqual(await verification.checkNow('fresh-done', 200), { ok: true, run: null });
  await waitForFinishedRun(broadcastRuns, runsBeforeSlowCheck, 'slow done-line run a timed-out check started');
  assert.deepEqual(statusesOf(await verification.checkNow('fresh-done', 200)), ['repo pass', 'agent-done-1 pass'], 'a check after one that ran out of wait returns the run that one started, so a done line slower than the wait still reports');
});

test('a built-in check gates a merge with no verification entry in config.json, judges the commit that lands afresh at every merge, and a passing one lets the merge through', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-built-in-gate-'));
  context.after(() => fs.rmSync(repoPath, { recursive: true, force: true }));
  git(repoPath, ['init', '--quiet']);
  writeFiles(repoPath, { 'README.md': 'base\n' });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'base']);
  const headSha = git(repoPath, ['rev-parse', 'HEAD']);
  let builtInStatus: 'pass' | 'fail' = 'fail';
  let builtInFreshness = 'board@1';
  const judgedCommits: (string | null)[] = [];
  const installed: { mergeGate: ((tree: { sig: string; dirty: boolean; headSha: string | null } | null) => Promise<{ allowed: boolean; reason?: string }>) | null } = { mergeGate: null };
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({}),
    builtInChecks: {
      outcomesOf: async (_session, commitSha) => { judgedCommits.push(commitSha); return [{ id: 'codemap', command: 'codemap check (built in)', status: builtInStatus, exitCode: null, outputTail: 'adds module imports the operator has not allowed: lib -> tools' }]; },
      requiredIdsOf: async () => ['codemap'],
      freshnessOf: () => builtInFreshness,
    },
    isSessionSandboxOn: () => true,
    broadcastControl: () => {},
    logger: console,
  });
  verification.attachSession({
    id: 'built-in-gate',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    on: () => {},
    worktreeLifecycle: {
      computeGateTree: async () => ({ sig: 'tree-fail', dirty: false, headSha }),
      snapshot: () => ({ baseSha: headSha, effectiveBase: null }),
      setMergeGate: (gate) => { installed.mergeGate = gate; },
    },
  });
  const checked = await verification.checkNow('built-in-gate', 10_000);
  assert.deepEqual(checked.ok ? checked.run?.checks.map((check) => `${check.id} ${check.status}`) : [], ['codemap fail'], 'the built-in check runs even with sessionSandbox on');
  const refused = await installed.mergeGate?.({ sig: 'tree-fail', dirty: false, headSha });
  assert.equal(refused?.allowed, false);
  assert.match(refused?.reason ?? '', /checks failed: codemap/);
  builtInStatus = 'pass';
  assert.deepEqual(await installed.mergeGate?.({ sig: 'tree-fail', dirty: false, headSha }), { allowed: true }, 'a merge judges the built-in check afresh, never from a run cached under the same tree');
  assert.deepEqual(judgedCommits, [null, headSha, headSha], 'session check judges the working tree, a merge judges the commit that lands');
  const cachedUnderSameTree = await verification.checkNow('built-in-gate', 10_000);
  assert.deepEqual(cachedUnderSameTree.ok ? cachedUnderSameTree.run?.checks.map((check) => `${check.id} ${check.status}`) : [], ['codemap fail'], 'session check reuses its run while neither the tree nor the built-in freshness moved');
  builtInFreshness = 'board@2';
  const rerunAfterBoardChange = await verification.checkNow('built-in-gate', 10_000);
  assert.deepEqual(rerunAfterBoardChange.ok ? rerunAfterBoardChange.run?.checks.map((check) => `${check.id} ${check.status}`) : [], ['codemap pass'], 'a built-in freshness change, such as a board edit, reruns session check under the same tree');
});

test('after a restart the page shows the verdict it showed before, a small turn checks it again, and neither the merge gate nor a parent reads it', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-shown-run-'));
  const stateFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-shown-run-state-'));
  context.after(() => { for (const folder of [repoPath, stateFolder]) fs.rmSync(folder, { recursive: true, force: true }); });
  const checkLogPath = path.join(stateFolder, 'checks.log');
  const holdPath = path.join(stateFolder, 'hold');
  git(repoPath, ['init', '--quiet']);
  writeFiles(repoPath, { 'check.js': `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(checkLogPath)}, 'ran '); if (fs.existsSync(${JSON.stringify(holdPath)})) setInterval(() => {}, 1000); process.exitCode = fs.existsSync('broken') ? 1 : 0;\n` });
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '--quiet', '-m', 'base']);
  const baseSha = git(repoPath, ['rev-parse', 'HEAD']);
  const checkCount = () => (fs.existsSync(checkLogPath) ? fs.readFileSync(checkLogPath, 'utf8').trim().split(' ').length : 0);
  const verdictOf = (run: VerificationRun | null | undefined) => run && [run.status, ...run.checks.map((check) => `${check.id} ${check.status}`)];
  let sig = 'tree-1';
  let timeoutSeconds: number | string = 60;
  const boot = () => {
    const broadcastRuns: VerificationRun[] = [];
    const turnEndBySessionId = new Map<string, () => void>();
    const mergeGateBySessionId = new Map<string, (tree: { sig: string; dirty: boolean; headSha: string | null } | null) => Promise<{ allowed: boolean; reason?: string }>>();
    const verification = createVerificationWiring({
      getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'log', command: `node ${path.join(repoPath, 'check.js')}` }], timeoutSeconds, gate: { enabled: true } } } }),
      isSessionSandboxOn: () => false,
      broadcastControl: (message) => { if (message.type === 'verification-run') broadcastRuns.push(VerificationRun.parse(message.run)); },
      shownRunsPath: path.join(stateFolder, 'shown-check-runs.json'),
      logger: console,
    });
    const attach = (id: string) => verification.attachSession({
      id, path: repoPath, ephemeral: false, agentDoneLines: [], hasOwnWorktree: true, worktreeDir: repoPath, on: (_event, listener) => { turnEndBySessionId.set(id, listener); },
      worktreeLifecycle: {
        computeGateTree: async () => ({ sig, dirty: false, headSha: baseSha }),
        snapshot: () => ({ baseSha, effectiveBase: null }),
        setMergeGate: (gate) => { if (gate !== null) mergeGateBySessionId.set(id, gate); },
      },
    });
    const endTurn = async (id: string) => {
      const countBefore = broadcastRuns.length;
      turnEndBySessionId.get(id)?.();
      await waitForFinishedRun(broadcastRuns, countBefore, `${id} shows its checks`);
      return broadcastRuns.at(-1);
    };
    return { verification, attach, endTurn, turnEndBySessionId, mergeGateBySessionId };
  };

  writeFiles(repoPath, { 'feature.txt': 'line\n'.repeat(PANEL_MIN_CHANGED_LINES + 1) });
  const first = boot();
  first.attach('shown-run');
  first.attach('waiting-child');
  const shownBefore = await first.endTurn('shown-run');
  await first.endTurn('waiting-child');
  assert.deepEqual(verdictOf(shownBefore), ['passed', 'log pass']);
  sig = 'tree-2';
  fs.writeFileSync(holdPath, '');
  first.turnEndBySessionId.get('shown-run')?.();
  await waitFor(() => checkCount() === 3, 'the check a shutdown cuts off started', VERIFICATION_RUN_DEADLINE_MS);
  await first.verification.stop();
  fs.rmSync(holdPath);

  sig = 'tree-1';
  const second = boot();
  second.attach('shown-run');
  second.verification.forgetClosedSessions((sessionId) => !['shown-run', 'waiting-child'].includes(sessionId));
  assert.deepEqual(await second.verification.shownRun('shown-run'), shownBefore);
  assert.equal(second.verification.latestRun('shown-run'), null, 'a parent is told only about runs of this server');
  assert.deepEqual(await second.mergeGateBySessionId.get('shown-run')?.({ sig, dirty: false, headSha: baseSha }), { allowed: true });
  assert.equal(checkCount(), 4, 'a merge runs the checks again, though the shown run passed on the same tree');
  sig = 'tree-3';
  writeFiles(repoPath, { 'feature.txt': 'one line\n', broken: '' });
  const failed = await second.endTurn('shown-run');
  assert.deepEqual(verdictOf(failed), ['failed', 'log fail'], 'a change below the panel threshold still replaces the shown verdict');
  timeoutSeconds = 'soon';
  const clockOfOneInstant = context.mock.method(clock, 'nowMs', () => failed?.finishedAt ?? 0);
  const refused = await second.endTurn('shown-run');
  clockOfOneInstant.mock.restore();
  assert.deepEqual(verdictOf(refused), ['failed', 'verification-config fail']);
  await second.verification.stop();

  const third = boot();
  third.attach('shown-run');
  assert.deepEqual(await third.verification.shownRun('shown-run'), refused, 'a refused configuration never comes back as passed');
  assert.deepEqual(verdictOf(await third.verification.shownRun('waiting-child')), ['passed', 'log pass'], 'a session that waits for its agent keeps its verdict while others are checked');
  third.verification.forgetClosedSessions((sessionId) => sessionId === 'waiting-child');
  third.verification.forgetSession('shown-run');
  await third.verification.stop();
  const fourth = boot();
  assert.deepEqual([await fourth.verification.shownRun('shown-run'), await fourth.verification.shownRun('waiting-child')], [null, null], 'closed sessions leave no verdict behind');
  await fourth.verification.stop();
});

test('checks mask delivered values before interleaving, tail truncation and saving the verdict', async (context) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-mask-check-'));
  context.after(() => fs.rmSync(repoPath, { recursive: true, force: true }));
  const value = 'first-part-second-part';
  const delivered = [value];
  writeFiles(repoPath, {
    'echo.js': `process.stdout.write('first-part-');
      setTimeout(() => process.stderr.write('second stream\\n'), 20);
      setTimeout(() => process.stdout.write('second-part'), 40);`,
    'tail.js': `process.stderr.write('${value}' + 'x'.repeat(${VERIFICATION_OUTPUT_TAIL_BYTES - 8}));`,
  });
  const runs: VerificationRun[] = [];
  const shownRunsPath = path.join(repoPath, 'shown.json');
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [repoPath]: { checks: [{ id: 'echo', command: 'node echo.js' }, { id: 'tail', command: 'node tail.js' }] } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: (message) => { if (message.type === 'verification-run') runs.push(VerificationRun.parse(message.run)); },
    shownRunsPath,
    logger: console,
  });
  let onTurnEnd = () => {};
  verification.attachSession({
    id: 'masked-check',
    path: repoPath,
    ephemeral: false,
    agentDoneLines: [],
    hasOwnWorktree: true,
    worktreeDir: repoPath,
    deliveredSecretValues: () => delivered,
    on: (_event, listener) => { onTurnEnd = listener; },
    worktreeLifecycle: {
      computeGateTree: async () => ({ sig: 'masked-tree', dirty: true, headSha: null }),
      snapshot: () => ({ baseSha: null, effectiveBase: null }),
      setMergeGate: () => {},
    },
  });
  onTurnEnd();
  await waitForFinishedRun(runs, 0, 'masked check verdict');
  await verification.stop();
  const last = runs.at(-1);
  assert.equal(last?.status, 'passed');
  assert.ok(last?.checks[0]?.outputTail.includes('second stream'));
  assert.ok(last?.checks[0]?.outputTail.includes(SECRET_MASK));
  assert.ok(last?.checks[1]?.outputTail.endsWith('x'.repeat(VERIFICATION_OUTPUT_TAIL_BYTES - 8)));
  for (const exposed of [JSON.stringify(runs), fs.readFileSync(shownRunsPath, 'utf8')]) assert.doesNotMatch(exposed, /first-part|ond-part/);
});
