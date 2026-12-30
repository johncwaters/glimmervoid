import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createSpawnGate } from '../server/spawn-gate.ts';
import { Session } from '../session/sessions.ts';
import { STATES } from '../shared/states.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { git } from './helpers/git-fixture.ts';

const execFileAsync = promisify(execFile);
const COPY_ON_WRITE_OFF = { canClone: async () => false };
const MINUTE_MS = 60_000;
const QUICK_CHECKOUT_DEADLINE_MS = 15_000;

interface GitCall { args: string[]; timeout: number | undefined }

function makeRepo(context: { after: (cleanup: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-create-failure-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-b', 'main'], repo);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init'], repo);
  return repo;
}

function killedByTimeout(stderr: string): Error {
  return Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', stderr });
}

function workspaceKilling(shouldKill: (args: string[]) => boolean, calls: GitCall[] = []) {
  return createGitWorkspace({
    cow: COPY_ON_WRITE_OFF,
    git: async (args, cwd, extra) => {
      calls.push({ args, timeout: extra?.timeout });
      const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
      if (shouldKill(args)) throw killedByTimeout('Updating files: 12%');
      return stdout;
    },
  });
}

const isWorktreeAdd = (args: string[]) => args[0] === 'worktree' && args[1] === 'add';

test('a checkout killed half way blocks the session, leaves nothing behind, and the same session starts on the next try', async (context) => {
  const repo = makeRepo(context);
  let isMachineLoaded = true;
  const calls: GitCall[] = [];
  const session = new Session({
    id: 'blocked-session', name: 'Blocked', path: repo, integrationBranch: 'main', worktreeRoot: path.join(path.dirname(repo), 'worktrees'),
    gitWorkspace: workspaceKilling((args) => isMachineLoaded && isWorktreeAdd(args), calls), ptySpawn: () => fakePty(),
  });
  context.after(() => session.destroy());
  const notices: unknown[] = [];
  session.on('worktree-blocked', ({ notice }: { notice: unknown }) => notices.push(notice));

  await session.start();

  assert.equal(session.hasLivePty, false);
  assert.equal(session.state, STATES.DORMANT);
  assert.equal(session.worktreeDir, null);
  assert.match(String(session.worktreeNotice), /Could not create a worktree for this session: timed out \(killed\): Updating files: 12%/);
  assert.deepEqual(notices, [session.worktreeNotice]);
  assert.equal(session.failureReason, session.worktreeNotice, 'its card can say why');
  assert.equal(git(['worktree', 'list', '--porcelain'], repo).match(/^worktree /gm)?.length, 1);
  assert.equal(git(['branch', '--list', 'glimmervoid/*'], repo).trim(), '');
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(repo), 'worktrees'), { recursive: true }).filter((entry) => String(entry).includes('blocked')), []);
  assert.ok(calls.filter(({ args }) => isWorktreeAdd(args)).every(({ timeout }) => (timeout ?? 0) > 4 * MINUTE_MS && (timeout ?? 0) <= 5 * MINUTE_MS), 'a large checkout gets minutes, and all its steps share them');

  isMachineLoaded = false;
  assert.equal(await session._provisionWorktree(), true);
  assert.ok(session.worktreeDir);
  assert.equal(session.worktreeNotice, null);
});

function refusing(refuses: (args: string[]) => boolean, stderr: string) {
  return createGitWorkspace({
    cow: COPY_ON_WRITE_OFF,
    git: async (args, cwd) => {
      if (refuses(args)) throw Object.assign(new Error('Command failed'), { stderr });
      return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
    },
  });
}

test('a repository git cannot read blocks the session, while a plain folder and a repository with no commit run in place', async (context) => {
  const repo = makeRepo(context);
  const isProbe = (args: string[]) => args.includes('--is-inside-work-tree');
  const isHeadRead = (args: string[]) => args.join(' ') === 'rev-parse HEAD';
  const unreadable = {
    'probe-timeout': { gitWorkspace: workspaceKilling(isProbe), notice: /timed out/ },
    'probe-refused': { gitWorkspace: refusing(isProbe, 'fatal: detected dubious ownership in repository'), notice: /dubious ownership/ },
    'probe-killed': { gitWorkspace: refusing(isProbe, ''), notice: /Command failed/ },
    'head-killed': { gitWorkspace: refusing(isHeadRead, ''), notice: /Command failed/ },
  };
  for (const [id, { gitWorkspace, notice }] of Object.entries(unreadable)) {
    const session = new Session({ id, name: id, path: repo, integrationBranch: 'main', gitWorkspace });
    context.after(() => session.destroy());
    assert.equal(await session._provisionWorktree(), false, id);
    assert.match(String(session.worktreeNotice), notice);
  }

  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), '');
  const brokenHead = new Session({ id: 'broken-head', name: 'Broken', path: repo, gitWorkspace: createGitWorkspace() });
  context.after(() => brokenHead.destroy());
  assert.equal(await brokenHead._provisionWorktree(), false);

  const plainFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-plain-'));
  const unbornRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-unborn-'));
  git(['init', '-b', 'main'], unbornRepo);
  for (const folder of [plainFolder, unbornRepo]) {
    const session = new Session({ id: path.basename(folder), name: 'In place', path: folder, gitWorkspace: createGitWorkspace() });
    context.after(() => { session.destroy(); fs.rmSync(folder, { recursive: true, force: true }); });
    assert.equal(await session._provisionWorktree(), true, folder);
    assert.equal(session.worktreeDir, null);
  }
});

test('a post-checkout hook that fails after a complete checkout keeps the worktree, and a long git error is cut', async (context) => {
  const repo = makeRepo(context);
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho "git-lfs was not found" >&2\nexit 2\n', { mode: 0o755 });
  const session = new Session({ id: 'hooked', name: 'Hooked', path: repo, integrationBranch: 'main', gitWorkspace: createGitWorkspace({ cow: COPY_ON_WRITE_OFF }) });
  const chatty = new Session({ id: 'chatty', name: 'Chatty', path: repo, integrationBranch: 'main', gitWorkspace: refusing(isWorktreeAdd, `${'x'.repeat(100_000)} the last words`) });
  context.after(() => { session.destroy(); chatty.destroy(); });

  assert.equal(await session._provisionWorktree(), true);
  assert.ok(session.worktreeDir);
  assert.equal(await chatty._provisionWorktree(), false);
  assert.match(String(chatty.worktreeNotice), /the last words$/);
  assert.ok(String(chatty.worktreeNotice).length < 2100);
});

type SpawnGate = Parameters<typeof createAgentApiWiring>[0]['spawnGate'];

function parentIn(repo: string, gitWorkspace: ReturnType<typeof createGitWorkspace>, spawnGate: SpawnGate) {
  const parent = new Session({ id: 'parent', name: 'Parent', path: repo, ptySpawn: () => fakePty() });
  const agentSessions = new Map<string, Session>();
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions,
    findSessionById: (sessionId) => (sessionId === parent.id ? parent : agentSessions.get(sessionId) ?? null),
    listAllSessions: () => [parent, ...agentSessions.values()],
    listBoardSessions: () => [parent, ...agentSessions.values()],
    makeSession: (project, _config, overrides) => new Session({
      id: project.id, name: project.name, path: project.path, parent: overrides?.parent ?? null, ephemeral: true, integrationBranch: 'main',
      gitWorkspace, ptySpawn: () => fakePty(),
    }),
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate,
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    logger: { warn: () => {} },
  });
  return { parent, agentApi, agentSessions };
}

test('a parent whose child gets no worktree is told the git error', async (context) => {
  const { parent, agentApi, agentSessions } = parentIn(makeRepo(context), workspaceKilling(isWorktreeAdd), createSpawnGate());
  context.after(() => parent.destroy());

  const reply = await agentApi.handle(parent, 'spawn', { prompt: 'fix the bug' });

  assert.equal(reply.status, 500);
  assert.match(JSON.stringify(reply.body), /was not started: Could not create a worktree for this session: timed out/);
  assert.equal(agentSessions.size, 0);
});

test('a child whose checkout is slow does not hold up a child in another repository', { timeout: QUICK_CHECKOUT_DEADLINE_MS }, async (context) => {
  const spawnGate = createSpawnGate();
  let finishCheckout = () => {};
  const checkoutHeld = new Promise<void>((resolve) => { finishCheckout = resolve; });
  const slowGit = createGitWorkspace({
    cow: COPY_ON_WRITE_OFF,
    git: async (args, cwd) => {
      if (isWorktreeAdd(args)) await checkoutHeld;
      return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
    },
  });
  const slow = parentIn(makeRepo(context), slowGit, spawnGate);
  const fast = parentIn(makeRepo(context), createGitWorkspace({ cow: COPY_ON_WRITE_OFF }), spawnGate);
  context.after(() => { for (const { parent, agentSessions } of [slow, fast]) { for (const child of agentSessions.values()) child.destroy(); parent.destroy(); } });

  const slowReply = slow.agentApi.handle(slow.parent, 'spawn', { prompt: 'big repository' });
  const fastReply = await fast.agentApi.handle(fast.parent, 'spawn', { prompt: 'small repository' });

  finishCheckout();
  assert.equal(fastReply.status, 200);
  assert.equal((await slowReply).status, 200);
});
