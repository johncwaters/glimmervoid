import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectEntry } from '../server/config-store.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { Session } from '../session/sessions.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { git, hasGit } from './helpers/git-fixture.ts';
import { waitFor } from './helpers/wait-for.ts';
import { plainSession } from './helpers/fake-session.ts';
import { STATES } from '../shared/states.ts';

test('add-session persists the workspace folder and chosen repositories', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-workspace-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const worktreeRoot = path.join(root, 'worktrees');
    const config: { projects: ProjectEntry[]; worktree: { root: string } } = { projects: [], worktree: { root: worktreeRoot } };
    const server = createControlServer(controlDeps(config, { generateProjectId: () => '12345678-session' }));
    const connection = connectControl<{ type: string; message?: string }>(server);
    connection.send({ type: 'add-session', name: 'Team Work', path: first, repos: [first, second] });
    await waitFor(() => config.projects.length > 0, 'workspace project added');
    assert.deepEqual(config.projects, [{
      id: '12345678-session',
      name: 'Team Work',
      path: path.join(worktreeRoot, 'ws-Team-Work-12345678'),
      repos: [first, second],
      dangerouslySkipPermissions: true,
    }]);
    assert.equal(fs.existsSync(config.projects[0].path), false);
    assert.equal(connection.sent.some((frame) => frame.type === 'error'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dashboard add-session asking for Sane YOLO while Sane YOLO is off starts on the machine permission default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-add-sane-yolo-off-'));
  try {
    const config: { projects: ProjectEntry[]; saneYolo: boolean; skipPermissionsByDefault: boolean } = { projects: [], saneYolo: false, skipPermissionsByDefault: false };
    const server = createControlServer(controlDeps(config, { generateProjectId: () => 'cccccccc-added' }));
    const connection = connectControl<{ type: string }>(server);
    connection.send({ type: 'add-session', name: 'stale-dialog', path: root, dangerouslySkipPermissions: true, saneYolo: true });
    await waitFor(() => config.projects.length > 0, 'session added with machine default');
    assert.equal(config.projects[0]?.dangerouslySkipPermissions, false);
    assert.equal(config.projects[0]?.saneYolo, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('add-session under a name a live session already holds adds it under the next free name', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-add-taken-'));
  try {
    const existing: ProjectEntry = { id: 'aaaaaaaa-existing', name: 'general-projects', path: root };
    const config: { projects: ProjectEntry[] } = { projects: [existing] };
    const existingSession = new Session({ id: existing.id, name: existing.name, path: root, ptySpawn: () => fakePty() });
    const server = createControlServer(controlDeps(config, { sessions: new Map([[existing.id, existingSession]]), generateProjectId: () => 'bbbbbbbb-added' }));
    const connection = connectControl<{ type: string; requestId?: string; ok?: boolean; error?: string | null; sessionId?: string; appliedSeq?: number }>(server);
    connection.send({ type: 'add-session', requestId: 'a1', name: 'general-projects', path: root });
    await waitFor(() => connection.sent.some((frame) => frame.requestId === 'a1'), 'add-session reply');
    const addReply = connection.sent.find((frame) => frame.requestId === 'a1');
    assert.equal(typeof addReply?.appliedSeq, 'number');
    assert.deepEqual({ ...addReply, appliedSeq: 0 }, { type: 'add-session-result', requestId: 'a1', ok: true, error: null, sessionId: 'bbbbbbbb-added', appliedSeq: 0 });
    assert.equal(config.projects[1]?.name, 'general-projects (2)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('add-session for a shell with no folder runs it in the home folder', async () => {
  const config: { projects: ProjectEntry[] } = { projects: [] };
  const server = createControlServer(controlDeps(config, { generateProjectId: () => 'cccccccc-shell' }));
  const connection = connectControl<{ type: string; requestId?: string; ok?: boolean }>(server);
  connection.send({ type: 'add-session', requestId: 's1', name: 'shell', path: '', agent: 'shell' });
  await waitFor(() => connection.sent.some((frame) => frame.requestId === 's1'), 'shell add-session reply');
  assert.equal(connection.sent.find((frame) => frame.requestId === 's1')?.ok, true);
  assert.equal(config.projects[0]?.path, os.homedir());
  assert.equal(config.projects[0]?.agent, 'shell');
});

test('add-session with a prompt submits it as the new session first prompt once the agent is ready', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-add-prompt-'));
  try {
    const config: { projects: ProjectEntry[] } = { projects: [] };
    const sessions = new Map<string, Session>();
    const pastedPrompts: Array<{ text: string; submit: boolean | undefined }> = [];
    const applyConfigReload = () => {
      for (const project of config.projects) {
        if (sessions.has(project.id)) continue;
        const session = plainSession(project.id, project.name, project.path);
        session.deliver = (text, options) => {
          pastedPrompts.push({ text, submit: options.submit });
          return { ok: true, kind: 'queued' };
        };
        sessions.set(project.id, session);
      }
    };
    const server = createControlServer(controlDeps(config, { sessions, applyConfigReload, generateProjectId: () => 'dddddddd-first' }));
    const connection = connectControl<{ type: string; requestId?: string; ok?: boolean }>(server);
    connection.send({ type: 'add-session', requestId: 'p1', name: 'first', path: root, prompt: '  Draw this repo on a board.  ' });
    await waitFor(() => connection.sent.some((frame) => frame.requestId === 'p1'), 'prompt add-session reply');
    assert.equal(connection.sent.find((frame) => frame.requestId === 'p1')?.ok, true);
    assert.deepEqual(pastedPrompts, [{ text: 'Draw this repo on a board.', submit: true }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quick-session copies a workspace session under the next free name and names a single-repo copy after its folder, without its conversation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-workspace-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const unnameableFolder = path.join(root, 'my+app');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.mkdirSync(unnameableFolder);
    const worktreeRoot = path.join(root, 'worktrees');
    const source: ProjectEntry = {
      id: 'aaaaaaaa-source',
      name: 'Team Work (2)',
      customTitle: 'Fix the login page',
      path: path.join(worktreeRoot, 'ws-Team-Work-2-aaaaaaaa'),
      repos: [first, second],
      baseBranch: 'staging',
      dangerouslySkipPermissions: true,
      resumeSessionId: 'conversation-of-the-source',
      wasWorking: true,
    };
    const renamedSource: ProjectEntry = { id: 'cccccccc-renamed', name: 'Fix the login page', path: first };
    const unnameableSource: ProjectEntry = { id: 'eeeeeeee-unnameable', name: 'My App', path: unnameableFolder };
    const config: { projects: ProjectEntry[]; worktree: { root: string } } = { projects: [source, renamedSource, unnameableSource], worktree: { root: worktreeRoot } };
    const sourceSession = new Session({ id: source.id, name: source.name, customTitle: source.customTitle, path: source.path, workspaceRepos: source.repos, dangerouslySkipPermissions: true, ptySpawn: () => fakePty() });
    const renamedSession = new Session({ id: renamedSource.id, name: renamedSource.name, path: first, ptySpawn: () => fakePty() });
    const unnameableSession = new Session({ id: unnameableSource.id, name: unnameableSource.name, path: unnameableFolder, ptySpawn: () => fakePty() });
    const copyIds = ['bbbbbbbb-copy', 'dddddddd-copy', 'ffffffff-copy'];
    const server = createControlServer(controlDeps(config, { sessions: new Map([[source.id, sourceSession], [renamedSource.id, renamedSession], [unnameableSource.id, unnameableSession]]), generateProjectId: () => copyIds.shift() ?? 'unexpected-copy' }));
    const connection = connectControl<{ type: string; requestId?: string; ok?: boolean; sessionId?: string; appliedSeq?: number }>(server);
    connection.send({ type: 'quick-session', id: source.id, requestId: 'q1' });
    assert.deepEqual(config.projects[3], {
      baseBranch: 'staging',
      id: 'bbbbbbbb-copy',
      name: 'Team Work',
      path: path.join(worktreeRoot, 'ws-Team-Work-bbbbbbbb'),
      repos: [first, second],
      dangerouslySkipPermissions: true,
    });
    const quickReply = connection.sent.find((frame) => frame.requestId === 'q1');
    assert.equal(typeof quickReply?.appliedSeq, 'number');
    assert.deepEqual({ ...quickReply, appliedSeq: 0 }, { type: 'add-session-result', requestId: 'q1', ok: true, error: null, sessionId: 'bbbbbbbb-copy', appliedSeq: 0 });
    connection.send({ type: 'quick-session', id: renamedSource.id, requestId: 'q2' });
    assert.equal(config.projects[4]?.name, 'first');
    connection.send({ type: 'quick-session', id: unnameableSource.id, requestId: 'q3' });
    assert.equal(config.projects[5]?.name, 'My App (2)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remove-session refuses a worktree with uncommitted work its badge has not seen, even on a discard nobody confirmed, then reports it closable to a check without removing it, then removes it once clean', { skip: !hasGit() }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-remove-'));
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-b', 'main'], repo);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Remove Test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial'], repo);
    const worktreeDir = path.join(root, 'worktree');
    git(['worktree', 'add', '-b', 'session-branch', worktreeDir, 'main'], repo);
    const session = new Session({ id: 'remove-probe-session', name: 'Remove Probe', path: repo, gitWorkspace: createGitWorkspace() });
    session.adoptWorktree({ worktreeDir, branch: 'session-branch', base: 'main', hasUnmergedWork: false, watch: false, emit: false });
    fs.writeFileSync(path.join(worktreeDir, 'unsaved.txt'), 'unsaved');
    const config = { projects: [{ id: 'remove-probe-session', name: 'Remove Probe', path: repo }] };
    const control = connectControl<{ type: string; requestId?: string; ok?: boolean; error?: string | null; canDiscardWork?: boolean; appliedSeq?: number }>(createControlServer(controlDeps(config, { sessions: new Map([['remove-probe-session', session]]) })));
    const replyTo = (requestId: string) => control.sent.find((frame) => frame.requestId === requestId);

    assert.equal(session.mergeStatus, 'none');
    control.send({ type: 'remove-session', id: 'remove-probe-session', requestId: 'unseen-discard', discardWork: true });
    await waitFor(() => replyTo('unseen-discard') !== undefined, 'unseen discard replied', 10000);
    assert.equal(replyTo('unseen-discard')?.ok, false);
    assert.deepEqual(config.projects.map((project) => project.id), ['remove-probe-session']);

    control.send({ type: 'remove-session', id: 'remove-probe-session', requestId: 'dirty' });
    await waitFor(() => replyTo('dirty') !== undefined, 'dirty removal replied', 10000);
    const dirtyReply = replyTo('dirty');
    assert.equal(typeof dirtyReply?.appliedSeq, 'number');
    assert.deepEqual({ ...dirtyReply, appliedSeq: 0 }, { type: 'remove-session-result', requestId: 'dirty', ok: false, error: 'This session has uncommitted changes or commits not merged into its base branch. Removing it deletes them.', canDiscardWork: true, appliedSeq: 0 });
    assert.deepEqual(config.projects.map((project) => project.id), ['remove-probe-session']);

    fs.rmSync(path.join(worktreeDir, 'unsaved.txt'));
    control.send({ type: 'remove-session', id: 'remove-probe-session', requestId: 'clean-check', checkOnly: true });
    await waitFor(() => replyTo('clean-check') !== undefined, 'clean check replied', 10000);
    assert.equal(replyTo('clean-check')?.ok, true);
    assert.deepEqual(config.projects.map((project) => project.id), ['remove-probe-session']);

    control.send({ type: 'remove-session', id: 'remove-probe-session', requestId: 'clean' });
    await waitFor(() => replyTo('clean') !== undefined, 'clean removal replied', 10000);
    assert.equal(replyTo('clean')?.ok, true);
    assert.deepEqual(config.projects, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remove-session asks before removing a session waiting for input, then removes it once confirmed', async () => {
  const session = plainSession('waiting-session');
  session.state = STATES.WAITING;
  const config = { projects: [{ id: 'waiting-session', name: 'waiting-session', path: 'C:/repo' }] };
  const control = connectControl<{ type: string; requestId?: string; ok?: boolean; error?: string | null; canDiscardWork?: boolean; appliedSeq?: number }>(createControlServer(controlDeps(config, { sessions: new Map([['waiting-session', session]]) })));
  const replyTo = (requestId: string) => control.sent.find((frame) => frame.requestId === requestId);

  control.send({ type: 'remove-session', id: 'waiting-session', requestId: 'unconfirmed' });
  await waitFor(() => replyTo('unconfirmed') !== undefined, 'unconfirmed removal replied');
  const unconfirmedReply = replyTo('unconfirmed');
  assert.equal(typeof unconfirmedReply?.appliedSeq, 'number');
  assert.deepEqual({ ...unconfirmedReply, appliedSeq: 0 }, { type: 'remove-session-result', requestId: 'unconfirmed', ok: false, error: 'This session is waiting for your input. Removing it stops the agent mid-task.', canDiscardWork: true, appliedSeq: 0 });
  assert.deepEqual(config.projects.map((project) => project.id), ['waiting-session']);

  control.send({ type: 'remove-session', id: 'waiting-session', requestId: 'confirmed', discardWork: true });
  await waitFor(() => replyTo('confirmed') !== undefined, 'confirmed removal replied');
  assert.equal(replyTo('confirmed')?.ok, true);
  assert.deepEqual(config.projects, []);

  control.send({ type: 'remove-session', id: 'already-removed-session', requestId: 'already-removed', discardWork: true });
  await waitFor(() => replyTo('already-removed') !== undefined, 'removal of an absent session replied');
  assert.equal(replyTo('already-removed')?.ok, true);
});
