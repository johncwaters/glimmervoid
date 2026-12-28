import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createSessionWorktreeLifecycle } from '../session/session-worktree-lifecycle.ts';
import { STATES, type SessionState } from '../shared/states.ts';
import type { GitWorkspace, MergeResult } from '../session/worktree/worktree-lifecycle-context.ts';
import { createVerificationWiring } from '../server/verification/verification-wiring.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { git } from './helpers/git-fixture.ts';

function lifecycleWithHeldMerge(hasUnmergedWork = true) {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-merge-status-'));
  let sessionState: SessionState = STATES.IDLE;
  let releaseMerge: (outcome: MergeResult) => void = () => {};
  const heldMerge = () => new Promise<MergeResult>((resolve) => { releaseMerge = resolve; });
  const gitWorkspace: GitWorkspace = {
    create: () => { throw new Error('not used'); },
    populate: () => {},
    hasUnmergedWork: () => hasUnmergedWork,
    discard: () => {},
    mergeBack: heldMerge,
    mergeKeep: heldMerge,
    rebaseOnly: async () => ({ rebased: false }),
  };
  const lifecycle = createSessionWorktreeLifecycle({
    id: 'merge-status-test',
    projectPath,
    gitWorkspace,
    autoRebase: false,
    port: {
      state: () => ({ state: sessionState, isDestroyed: false, isTeardownPending: false, hasLivePty: true }),
      emit: () => {},
      recordDecision: () => {},
      deliver: () => ({ ok: true, kind: "pasted" }),
    },
  });
  lifecycle.adoptWorktree({ worktreeDir: projectPath, branch: 'session-branch', base: 'main', watch: false, emit: false });
  return {
    lifecycle,
    projectPath,
    gitWorkspace,
    exitAgent: () => { sessionState = STATES.DONE; },
    releaseMerge: (outcome: MergeResult) => releaseMerge(outcome),
    cleanup: () => fs.rmSync(projectPath, { recursive: true, force: true }),
  };
}

test('a merge outcome lands whether the agent stays alive or exits while the merge runs', async () => {
  const parkedRun = lifecycleWithHeldMerge();
  const parkedMerge = parkedRun.lifecycle.mergeAndContinue();
  parkedRun.exitAgent();
  await parkedRun.lifecycle.settleOnExit();
  parkedRun.releaseMerge({ merged: false, parked: true, reason: 'conflict', conflicts: ['a.ts'] });
  await parkedMerge;
  assert.equal(parkedRun.lifecycle.snapshot().mergeStatus, 'parked');
  assert.deepEqual(parkedRun.lifecycle.snapshot().mergeConflicts, ['a.ts']);
  parkedRun.cleanup();

  const mergedRun = lifecycleWithHeldMerge();
  const fullMerge = mergedRun.lifecycle.mergeWorktree();
  mergedRun.exitAgent();
  await mergedRun.lifecycle.settleOnExit();
  mergedRun.releaseMerge({ merged: true });
  await fullMerge;
  assert.equal(mergedRun.lifecycle.snapshot().mergeStatus, 'merged');
  mergedRun.cleanup();

  const discardedRun = lifecycleWithHeldMerge(false);
  const mergeDuringDiscard = discardedRun.lifecycle.mergeWorktree();
  discardedRun.exitAgent();
  await discardedRun.lifecycle.settleOnExit();
  discardedRun.releaseMerge({ merged: true });
  await mergeDuringDiscard;
  assert.equal(discardedRun.lifecycle.snapshot().mergeStatus, 'merged');
  discardedRun.cleanup();

  const liveRun = lifecycleWithHeldMerge();
  const liveMerge = liveRun.lifecycle.mergeWorktree();
  liveRun.releaseMerge({ merged: true });
  await liveMerge;
  assert.equal(liveRun.lifecycle.snapshot().mergeStatus, 'merged');
  liveRun.cleanup();
});

test('a push is refused until the required checks pass on the current tree, naming the failing check', async () => {
  const run = lifecycleWithHeldMerge();
  execFileSync('git', ['init', '--quiet'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'start'], { cwd: run.projectPath });
  let mergeKeepCalls = 0;
  let landedExpectedHeadSha: string | null | undefined;
  run.gitWorkspace.mergeKeep = async (args) => { mergeKeepCalls += 1; landedExpectedHeadSha = args.expectedHeadSha; return { merged: true }; };
  let checkCommand = 'node does-not-exist.js';
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [run.projectPath]: { checks: [{ id: 'unit', command: checkCommand }], gate: { enabled: true } } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: () => {},
    logger: console,
  });
  verification.attachSession({
    id: 'merge-status-test',
    path: run.projectPath,
    ephemeral: false,
    agentDoneLines: [],
    hasOwnWorktree: true,
    worktreeDir: run.projectPath,
    on: () => {},
    worktreeLifecycle: run.lifecycle,
  });

  const refused = await run.lifecycle.mergeAndContinue({ force: true });
  assert.equal(refused.merged, false);
  assert.match(refused.reason ?? '', /^checks failed: unit/);
  assert.equal(mergeKeepCalls, 0);

  checkCommand = 'node --version';
  fs.writeFileSync(path.join(run.projectPath, 'changed.txt'), 'new tree\n');
  const dirtyRefusal = await run.lifecycle.mergeAndContinue({ force: true });
  assert.match(String(dirtyRefusal.reason), /^uncommitted changes/);
  execFileSync('git', ['add', '.'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'change'], { cwd: run.projectPath });
  const landed = await run.lifecycle.mergeAndContinue({ force: true });
  assert.equal(landed.merged, true);
  assert.equal(mergeKeepCalls, 1);
  assert.equal(landedExpectedHeadSha, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: run.projectPath }).toString().trim());
  run.cleanup();
});

test('a push or finish while a landing waits on its gate or merges is refused at once, so later commits never ride that landing', async () => {
  const run = lifecycleWithHeldMerge();
  execFileSync('git', ['init', '--quiet'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'start'], { cwd: run.projectPath });
  let mergeKeepCalls = 0;
  const heldMergeKeep = run.gitWorkspace.mergeKeep;
  run.gitWorkspace.mergeKeep = (args) => { mergeKeepCalls += 1; return heldMergeKeep(args); };
  const verdictReleases: Array<(verdict: { allowed: true } | { allowed: false; reason: string }) => void> = [];
  run.lifecycle.setMergeGate(() => new Promise((resolve) => { verdictReleases.push(resolve); }));
  const firstPush = run.lifecycle.mergeAndContinue();
  while (verdictReleases.length < 1) await new Promise((resolve) => setImmediate(resolve));
  const pushDuringTheGate = await run.lifecycle.mergeAndContinue();
  assert.equal(pushDuringTheGate.reason, 'merge-in-progress');
  const finishDuringTheGate = await run.lifecycle.mergeWorktree();
  assert.equal(finishDuringTheGate.reason, 'merge-in-progress');
  verdictReleases[0]({ allowed: true });
  while (run.lifecycle.snapshot().mergeStatus !== 'merging') await new Promise((resolve) => setImmediate(resolve));
  const pushDuringTheMerge = await run.lifecycle.mergeAndContinue();
  assert.equal(pushDuringTheMerge.reason, 'merge-in-progress');
  assert.equal(verdictReleases.length, 1);
  assert.equal(mergeKeepCalls, 1);
  run.releaseMerge({ merged: true });
  await firstPush;
  run.cleanup();
});

function gatedRepo(checks: Array<{ id: string; command: string }>, { ephemeral = false, timeoutSeconds = 300 } = {}) {
  const run = lifecycleWithHeldMerge();
  execFileSync('git', ['init', '--quiet'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'start'], { cwd: run.projectPath });
  const landing = { mergeKeepCalls: 0 };
  run.gitWorkspace.mergeKeep = async () => { landing.mergeKeepCalls += 1; return { merged: true }; };
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({ repos: { [run.projectPath]: { checks, timeoutSeconds, gate: { enabled: true } } } }),
    isSessionSandboxOn: () => false,
    broadcastControl: () => {},
    logger: console,
  });
  verification.attachSession({
    id: 'merge-status-test',
    path: run.projectPath,
    ephemeral,
    agentDoneLines: [],
    hasOwnWorktree: true,
    worktreeDir: run.projectPath,
    on: () => {},
    worktreeLifecycle: run.lifecycle,
  });
  return { run, landing, verification };
}

test('a spawned child session push is refused while a required check fails', async () => {
  const { run, landing } = gatedRepo([{ id: 'unit', command: 'node does-not-exist.js' }], { ephemeral: true });
  const refused = await run.lifecycle.mergeAndContinue({ force: true });
  assert.match(refused.reason ?? '', /^checks failed: unit/);
  assert.equal(landing.mergeKeepCalls, 0);
  run.cleanup();
});

test('a pending Coherence journal does not count as uncommitted work at the merge gate', async () => {
  const { run, landing } = gatedRepo([{ id: 'unit', command: 'node --version' }]);
  fs.mkdirSync(path.join(run.projectPath, '.coherence', 'journal'), { recursive: true });
  fs.writeFileSync(path.join(run.projectPath, '.coherence', 'journal', 'turn.jsonl'), '{}\n');
  const landed = await run.lifecycle.mergeAndContinue({ force: true });
  assert.equal(landed.merged, true);
  assert.equal(landing.mergeKeepCalls, 1);
  run.cleanup();
});

test('an uncommitted edit under .coherence outside its record stores counts as uncommitted work at the merge gate', async () => {
  const { run, landing } = gatedRepo([{ id: 'gate', command: 'node .coherence/gate.js' }]);
  fs.mkdirSync(path.join(run.projectPath, '.coherence'), { recursive: true });
  fs.writeFileSync(path.join(run.projectPath, '.coherence', 'gate.js'), 'process.exit(1);\n');
  execFileSync('git', ['add', '.'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'gate'], { cwd: run.projectPath });
  fs.writeFileSync(path.join(run.projectPath, '.coherence', 'gate.js'), 'process.exit(0);\n');
  const refused = await run.lifecycle.mergeAndContinue({ force: true });
  assert.match(String(refused.reason), /^uncommitted changes/);
  assert.equal(landing.mergeKeepCalls, 0);
  run.cleanup();
});

test('a check that outlives its timeout through a grandchild is reported as timed out without waiting for the grandchild', { skip: process.platform === 'win32' }, async () => {
  const { run, landing } = gatedRepo([{ id: 'slow', command: 'node slow-check.js' }], { timeoutSeconds: 5 });
  fs.writeFileSync(path.join(run.projectPath, 'slow-check.js'), "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });\nsetTimeout(() => {}, 60000);\n");
  execFileSync('git', ['add', '.'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'slow check'], { cwd: run.projectPath });
  const startedAtMs = Date.now();
  const refused = await run.lifecycle.mergeAndContinue({ force: true });
  assert.ok(Date.now() - startedAtMs < 15000, `the gate waited ${Date.now() - startedAtMs} ms`);
  assert.match(String(refused.reason), /slow/);
  assert.equal(landing.mergeKeepCalls, 0);
  run.cleanup();
});

test('stopping verification kills a running check and the processes it started', { skip: process.platform === 'win32' }, async () => {
  const { run, verification } = gatedRepo([{ id: 'slow', command: 'node slow-check.js' }]);
  const grandchildPidFile = path.join(run.projectPath, 'grandchild.pid');
  fs.writeFileSync(path.join(run.projectPath, 'slow-check.js'), `const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });\nrequire('node:fs').writeFileSync(${JSON.stringify(`${grandchildPidFile}.tmp`)}, String(grandchild.pid));\nrequire('node:fs').renameSync(${JSON.stringify(`${grandchildPidFile}.tmp`)}, ${JSON.stringify(grandchildPidFile)});\nsetTimeout(() => {}, 60000);\n`);
  fs.writeFileSync(path.join(run.projectPath, '.gitignore'), 'grandchild.pid*\n');
  execFileSync('git', ['add', '.'], { cwd: run.projectPath });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'slow check'], { cwd: run.projectPath });
  const pendingPush = run.lifecycle.mergeAndContinue({ force: true });
  const deadlineMs = Date.now() + 10000;
  while (!fs.existsSync(grandchildPidFile) && Date.now() < deadlineMs) await new Promise((resolve) => setTimeout(resolve, 50));
  const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8'));
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  await verification.stop();
  await pendingPush;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(grandchildPid, 0), { code: 'ESRCH' });
  run.cleanup();
});

function autoRebasingSession(rebaseSigningArgs: string[]) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-auto-rebase-'));
  const commit = (cwd: string, file: string, message: string) => {
    fs.writeFileSync(path.join(cwd, file), `${message}\n`);
    git(['add', '-A'], cwd);
    git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message], cwd);
  };
  git(['init', '--quiet', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Glimmervoid Test'], repo);
  commit(repo, 'README.md', 'init');
  const gitWorkspace = createGitWorkspace({ rebaseSigningArgs: async () => rebaseSigningArgs });
  let isSessionEnded = false;
  const startSession = async () => {
    const workspace = await gitWorkspace.create({ owner: 'lane:test', projectPath: repo, teamId: 'session', label: 'loop', baseBranch: 'main' });
    const lifecycle = createSessionWorktreeLifecycle({
      id: 'auto-rebase-test',
      projectPath: repo,
      gitWorkspace,
      port: {
        state: () => ({ state: STATES.IDLE, isDestroyed: isSessionEnded, isTeardownPending: false, hasLivePty: true }),
        emit: () => {},
        recordDecision: () => {},
        deliver: () => ({ ok: true, kind: "pasted" }),
      },
    });
    lifecycle.adoptWorktree({ worktreeDir: workspace.cwd, branch: workspace.branch ?? null, base: 'main', watch: false, emit: false });
    return { workspace, lifecycle };
  };
  const rebaseStartsIn = (worktree: string) => git(['reflog', 'show', '--format=%gs', 'HEAD'], worktree).split('\n').filter((entry) => entry.startsWith('rebase (start)')).length;
  return { repo, commit, startSession, rebaseStartsIn, cleanup: () => { isSessionEnded = true; fs.rmSync(repo, { recursive: true, force: true }); } };
}

const UNSIGNABLE_REBASE_ARGS = ['gpg.format=ssh', 'gpg.ssh.program=ssh-keygen', `user.signingkey=${path.join(os.tmpdir(), 'glimmervoid-missing-signing-key')}`, 'commit.gpgsign=true'].flatMap((setting) => ['-c', setting]);

test('an auto-rebase the server cannot sign is tried once per HEAD and target, not again on every worktree check', async () => {
  const session = autoRebasingSession(UNSIGNABLE_REBASE_ARGS);
  try {
    const { workspace, lifecycle } = await session.startSession();
    session.commit(workspace.cwd, 'session.txt', 'session work');
    session.commit(session.repo, 'main.txt', 'main advances');
    for (let check = 0; check < 3; check += 1) await lifecycle.checkWorktreeChange();
    assert.equal(session.rebaseStartsIn(workspace.cwd), 1);
  } finally { session.cleanup(); }
});

test('auto-rebase never rewrites a branch the agent checked out in place of the session branch', async () => {
  const session = autoRebasingSession([]);
  try {
    const { workspace, lifecycle } = await session.startSession();
    git(['checkout', '--quiet', '-b', 'operator/pull-request'], workspace.cwd);
    session.commit(workspace.cwd, 'pr.txt', 'pull request work');
    session.commit(session.repo, 'main.txt', 'main advances');
    for (let check = 0; check < 3; check += 1) await lifecycle.checkWorktreeChange();
    assert.equal(session.rebaseStartsIn(workspace.cwd), 0);
  } finally { session.cleanup(); }
});
