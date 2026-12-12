import './helpers/isolate-home.ts';
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';

import { createBackend, runAutoResume, persistSessionField, decideWasActiveFlip } from '../server/backend/backend.ts';
import { createConfigStore } from '../server/config-store.ts';
import type { ConfigStore } from '../server/config-store.ts';
import type { RegistryConfig } from '../server/session/session-registry.ts';
import { createSessionEventWiring } from '../server/session/session-event-wiring.ts';
import { createMemoryAdmission, createSpawnGate } from '../server/spawn-gate.ts';
import { Session } from '../session/sessions.ts';
import { HookRouter } from '../detection/hook-source.ts';
import { encodeProjectDir } from '../session/core/conversation-history.ts';
import { AUTO_CONTINUE_PROMPT, resumePromptFor } from '../session/core/auto-resume.ts';
import { ASK_USER_QUESTION_TOOL_NAME } from '../shared/contracts/session.ts';
import { STATES } from '../shared/states.ts';
import { UNREACHABLE_PID, fakePty } from './helpers/fake-pty.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { waitFor } from './helpers/wait-for.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';

interface SpawnCall {
  id?: string;
  file: string;
  args: string[];
}

const restoreVendorHomesAfterTest: { restore: () => void } = { restore: () => {} };

beforeEach(() => {
  restoreVendorHomesAfterTest.restore = isolateTranscriptHomes(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-backend-auto-resume-')));
});

afterEach(() => {
  restoreVendorHomesAfterTest.restore();
});

function writeClaudeTranscript(cwd: string, resumeSessionId: string): void {
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  assert.ok(claudeConfigDir, 'beforeEach gives every test its own CLAUDE_CONFIG_DIR');
  const transcriptPath = path.join(
    claudeConfigDir,
    'projects',
    encodeProjectDir(cwd),
    `${resumeSessionId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, '', 'utf8');
}

async function withStoreAsync<T>(
  cfg: Record<string, unknown>,
  fn: (store: ConfigStore, configPath: string) => Promise<T>,
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-autoresume-'));
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    return await fn(createConfigStore(), p);
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function asWin32(fn: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(original, 'process.platform is an own property to restore');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try { await fn(); }
  finally { Object.defineProperty(process, 'platform', original); }
}

test('persistSessionField writes the field to disk and to the in-memory config', async () => {
  await withStoreAsync({ projects: [{ id: 'p1', name: 'proj', path: 'C:/proj' }] }, async (store, p) => {
    await persistSessionField(store, store.config, 'p1', 'resumeSessionId', 'abcd1234-0000-0000-0000-abcdabcdabcd');
    const onDisk = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.equal(onDisk.projects[0].resumeSessionId, 'abcd1234-0000-0000-0000-abcdabcdabcd');
    assert.equal(store.config.projects[0].resumeSessionId, 'abcd1234-0000-0000-0000-abcdabcdabcd', 'in-memory config updated too');
  });
});

test('persistSessionField no-ops for an id absent from cfg.projects (ephemeral sessions never written)', async () => {
  await withStoreAsync({ projects: [{ id: 'p1', name: 'proj', path: 'C:/proj' }] }, async (store, p) => {
    const before = fs.readFileSync(p, 'utf8');
    await persistSessionField(store, store.config, 'ephemeral-not-in-config', 'resumeSessionId', 'abcd1234-0000-0000-0000-abcdabcdabcd');
    const after = fs.readFileSync(p, 'utf8');
    assert.equal(after, before, 'disk untouched for an unknown session id');
    assert.equal(store.config.projects.length, 1, 'no phantom project added in memory');
  });
});

function fakeIPty(): pty.IPty {
  const disposable = { dispose() {} };
  return {
    pid: UNREACHABLE_PID,
    cols: 80,
    rows: 24,
    process: 'fake',
    handleFlowControl: false,
    onData: () => disposable,
    onExit: () => disposable,
    resize() {},
    clear() {},
    write() {},
    kill() {},
    pause() {},
    resume() {},
  };
}

function fakeSession(id: string, resumeSessionId: string | null, calls: SpawnCall[], agent?: string): Session {
  return new Session({
    id,
    ...(agent ? { agent } : {}),
    name: id,
    path: process.cwd(),
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: (file: string, args: string[]) => { calls.push({ id, file, args }); return fakePty(); },
    resumeSessionId,
  });
}

function autoResumeConfig(projects: Record<string, unknown>[], autoResume: boolean): RegistryConfig {
  return {
    autoResume,
    projects: projects.map((project) => ({ name: String(project.id), path: process.cwd(), ...project })) as RegistryConfig['projects'],
  };
}

test('runAutoResume spawns a picked session with --resume <id>, even when its transcript sits under a former worktree, continues one that was mid-turn, restarts a live shell however long it sat idle, and leaves non-picked ones alone', async () => {
  const calls: SpawnCall[] = [];
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(process.cwd(), resumeSessionId);
  const movedResumeSessionId = '9c1e7b20-5d4f-4e8a-b3a1-2f6d0c9e8a71';
  writeClaudeTranscript(path.join(os.tmpdir(), 'glimmervoid-former-worktree-sqacw8'), movedResumeSessionId);
  const picked = fakeSession('picked', resumeSessionId, calls);
  const moved = fakeSession('moved', movedResumeSessionId, calls);
  const working = fakeSession('working', resumeSessionId, calls);
  const dormantNoFlag = fakeSession('not-active', null, calls);
  const noId = fakeSession('no-id', null, calls);
  const shell = fakeSession('shell', null, calls, 'shell');
  const sessionsMap = new Map([
    ['picked', picked],
    ['moved', moved],
    ['working', working],
    ['not-active', dormantNoFlag],
    ['no-id', noId],
    ['shell', shell],
  ]);
  const cfg = autoResumeConfig([
    { id: 'picked', wasActive: true, wasWorking: false, resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' },
    { id: 'moved', wasActive: true, wasWorking: false, resumeSessionId: movedResumeSessionId },
    { id: 'working', wasActive: true, wasWorking: true, resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' },
    { id: 'not-active', wasActive: false, resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' },
    { id: 'no-id', wasActive: true },
    { id: 'shell', agent: 'shell', wasActive: true, wasWorking: true, lastWorkedAt: 0 },
  ], true);
  try {
    await runAutoResume(sessionsMap, cfg, createSpawnGate());
    assert.deepEqual(calls.map((call) => call.id).sort(), ['moved', 'picked', 'shell', 'working'], 'only the picked sessions spawned');
    const argsOf = (id: string) => calls.find((call) => call.id === id)?.args ?? [];
    const resumeIdOf = (id: string) => {
      const resumeFlagIndex = argsOf(id).indexOf('--resume');
      return resumeFlagIndex === -1 ? null : argsOf(id)[resumeFlagIndex + 1];
    };
    assert.equal(resumeIdOf('picked'), '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5');
    assert.equal(resumeIdOf('working'), '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5');
    assert.equal(resumeIdOf('moved'), movedResumeSessionId, 'a transcript under a former worktree path still resumes');
    assert.equal(argsOf('working').at(-1), AUTO_CONTINUE_PROMPT, 'a mid-turn session without injected hooks is told to continue in its launch prompt');
    assert.equal(working.pendingResumeNote(), null, 'no hook will fetch the note, so none is held back');
    assert.ok(!argsOf('picked').includes(AUTO_CONTINUE_PROMPT), 'an idle session resumes without a prompt');
    assert.equal(picked.state, STATES.STARTING);
    assert.ok(!argsOf('shell').includes(AUTO_CONTINUE_PROMPT), 'a shell is never typed the continue prompt');
    assert.equal(dormantNoFlag.state, STATES.DORMANT, 'not-active session never spawned');
    assert.equal(noId.state, STATES.DORMANT, 'no-id session never spawned');
  } finally {
    picked.destroy(); moved.destroy(); working.destroy(); dormantNoFlag.destroy(); noId.destroy(); shell.destroy();
  }
});

function hookedResumeSession(id: string, calls: SpawnCall[]): Session {
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(process.cwd(), resumeSessionId);
  return new Session({
    id,
    name: id,
    path: process.cwd(),
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: (file: string, args: string[]) => { calls.push({ id, file, args }); return fakePty(); },
    resumeSessionId,
    hookRouter: new HookRouter(),
    getHookPort: () => 9,
    titleQuietFallbackMs: 50,
  });
}

test('a resume note the rewake hook took is still pasted into the terminal when no turn starts before the deadline, as on a Claude Code that ignores asyncRewake', async () => {
  const calls: SpawnCall[] = [];
  const session = hookedResumeSession('hookless-resume', calls);
  try {
    await session.start({ resumePrompt: AUTO_CONTINUE_PROMPT });
    assert.ok(!calls[0].args.includes(AUTO_CONTINUE_PROMPT), 'the note is held for the rewake hook');
    assert.equal(session.takeResumeNote(), AUTO_CONTINUE_PROMPT);
    assert.equal(session.takeResumeNote(), null, 'the hook gets the note once');
    await waitFor(() => session.pendingResumeNote() === null);
    assert.ok(session.hasPendingPaste(), 'the note no turn confirmed is queued as a terminal paste');
  } finally {
    session.destroy();
  }
});

test('a resume note whose rewake started a turn is never pasted', async () => {
  const session = hookedResumeSession('rewoken-resume', []);
  try {
    await session.start({ resumePrompt: AUTO_CONTINUE_PROMPT });
    session.takeResumeNote();
    session._ingestHookSignal({ signal: 'working', source: 'hook', ts: Date.now(), event: 'UserPromptSubmit', payload: { prompt: AUTO_CONTINUE_PROMPT } });
    assert.equal(session.pendingResumeNote(), null);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(!session.hasPendingPaste());
  } finally {
    session.destroy();
  }
});

test('a held resume note is dropped when the operator kills the session before the deadline, so a stopped session is never revived to receive it', async () => {
  const session = hookedResumeSession('exited-resume', []);
  try {
    await session.start({ resumePrompt: AUTO_CONTINUE_PROMPT });
    session.killSession();
    assert.equal(session.state, STATES.DONE);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(session.pendingResumeNote(), null);
    assert.ok(!session.hasPendingPaste(), 'no paste is queued to restart the exited session');
  } finally {
    session.destroy();
  }
});

test('runAutoResume spawns nothing when autoResume is false (kill switch)', async () => {
  const calls: SpawnCall[] = [];
  const picked = fakeSession('picked', '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5', calls);
  const sessionsMap = new Map([['picked', picked]]);
  const cfg = autoResumeConfig(
    [{ id: 'picked', wasActive: true, resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' }],
    false,
  );
  try {
    await runAutoResume(sessionsMap, cfg, createSpawnGate());
    assert.equal(calls.length, 0);
    assert.equal(picked.state, STATES.DORMANT);
  } finally {
    picked.destroy();
  }
});

test('runAutoResume does not double-spawn a session started externally while queued behind the gate, and that external start still continues the mid-turn task', async () => {
  const calls: SpawnCall[] = [];
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(process.cwd(), resumeSessionId);
  const sess = fakeSession('race', resumeSessionId, calls);
  const sessionsMap = new Map([['race', sess]]);
  const cfg = autoResumeConfig(
    [{ id: 'race', wasActive: true, wasWorking: true, resumeSessionId }],
    true,
  );
  const gate = createSpawnGate();
  try {
    const blocker: { release: (() => void) | null } = { release: null };
    const blocked = gate.run(() => new Promise<void>((resolve) => { blocker.release = resolve; }));

    const done = runAutoResume(sessionsMap, cfg, gate);

    await sess.start();
    assert.equal(calls.length, 1, 'the external start spawned once');
    assert.equal(sess.state, STATES.STARTING);
    assert.equal(calls[0].args.at(-1), AUTO_CONTINUE_PROMPT, 'the operator opening the session first still gets the continue prompt');

    assert.ok(blocker.release, 'the blocker is holding the gate');
    blocker.release();
    await blocked;
    await done;

    assert.equal(calls.length, 1, 'the gate-queued auto-resume job re-checked and saw the session was no longer DORMANT');

    sess.killSession();
    sess.restart();
    await waitFor(() => calls.length === 2);
    assert.ok(!calls[1].args.includes(AUTO_CONTINUE_PROMPT), 'a later restart never repeats the continue prompt');
  } finally {
    sess.destroy();
  }
});

test('runAutoResume holds each start until memory headroom covers its reserve plus starts admitted in the last 30 s', async () => {
  const calls: SpawnCall[] = [];
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(process.cwd(), resumeSessionId);
  const first = fakeSession('first', resumeSessionId, calls);
  const second = fakeSession('second', resumeSessionId, calls);
  const megabyte = 1024 * 1024;
  let headroomBytes = 100 * megabyte;
  let clockMs = 0;
  const spawnedAtEachRecheck: number[] = [];
  const memoryAdmission = createMemoryAdmission({
    readHeadroom: async () => ({ ok: true, headroomBytes }),
    reserveBytesFor: () => 600 * megabyte,
    nowMs: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
      spawnedAtEachRecheck.push(calls.length);
      if (spawnedAtEachRecheck.length === 2) headroomBytes = 700 * megabyte;
    },
  });
  const cfg = autoResumeConfig([
    { id: 'first', wasActive: true, resumeSessionId },
    { id: 'second', wasActive: true, resumeSessionId },
  ], true);
  try {
    await runAutoResume(new Map([['first', first], ['second', second]]), cfg, createSpawnGate({ memoryAdmission }));
    assert.deepEqual(spawnedAtEachRecheck, [0, 0, 1, 1, 1, 1, 1, 1], 'first waits for headroom, second waits out the first reservation');
    assert.deepEqual(calls.map((call) => call.id), ['first', 'second']);
    assert.deepEqual(memoryAdmission.gateStatus(), { headroomBytes: 700 * megabyte, headroomReadAtMs: clockMs, heldStartCount: 0 }, 'the health snapshot sees the last reading and no start left held');
  } finally {
    first.destroy(); second.destroy();
  }
});

test('a start reservation shrinks by what its session measurably uses and ends when its session exits, so the next start waits on neither', async () => {
  const calls: SpawnCall[] = [];
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(process.cwd(), resumeSessionId);
  const first = fakeSession('first', resumeSessionId, calls);
  const second = fakeSession('second', resumeSessionId, calls);
  const third = fakeSession('third', null, calls);
  const megabyte = 1024 * 1024;
  let measuredBytes: number | null = 550 * megabyte;
  let clockMs = 0;
  let recheckCount = 0;
  const memoryAdmission = createMemoryAdmission({
    readHeadroom: async () => ({ ok: true, headroomBytes: 700 * megabyte }),
    reserveBytesFor: () => 600 * megabyte,
    nowMs: () => clockMs,
    sleep: async (ms) => { clockMs += ms; recheckCount += 1; },
  });
  const cfg = autoResumeConfig([
    { id: 'first', wasActive: true, resumeSessionId },
    { id: 'second', wasActive: true, resumeSessionId },
  ], true);
  for (const session of [first, second, third]) session.measureResidentBytes = async () => measuredBytes;
  const gate = createSpawnGate({ memoryAdmission });
  try {
    await runAutoResume(new Map([['first', first], ['second', second]]), cfg, gate);
    assert.deepEqual(calls.map((call) => call.id), ['first', 'second']);
    assert.equal(recheckCount, 0, 'the second start counts only the 50 MB the first has yet to use');
    measuredBytes = null;
    first.emit('exit');
    second.emit('exit');
    await gate.run(() => third.start(), { claimant: third });
    assert.equal(recheckCount, 0, 'reservations of exited sessions hold nothing back');
  } finally {
    first.destroy(); second.destroy(); third.destroy();
  }
});

test('createBackend defers boot auto-resume until the HTTP listener has a hook port, and hands a mid-turn session its continue note once through the resumenote hook instead of its launch prompt', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-autoresume-cfg-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-autoresume-proj-'));
  const cfgPath = path.join(cfgDir, 'config.json');
  const resumeSessionId = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';
  writeClaudeTranscript(projectDir, resumeSessionId);
  fs.writeFileSync(cfgPath, JSON.stringify({
    autoResume: true,
    checkForUpdates: false,
    sessionMemoryReserveMB: 0,
    projects: [{
      id: 'boot-picked',
      name: 'boot-picked',
      path: projectDir,
      wasActive: true,
      wasWorking: true,
      resumeSessionId,
    }],
    teams: [],
    repoRoots: [],
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  const originalSpawn = pty.spawn;
  const calls: SpawnCall[] = [];
  const spawnListeners: Array<() => void> = [];
  const live: { backend: ReturnType<typeof createBackend> | null } = { backend: null };
  const resumeNoteFrom = async (resumeNoteUrl: string) => {
    const replyText = await (await fetch(resumeNoteUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).text();
    return replyText ? JSON.parse(replyText).resumeNote : undefined;
  };
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  pty.spawn = (file: string, args: string[] | string) => {
    calls.push({ file, args: Array.isArray(args) ? args : [args] });
    for (const listener of spawnListeners) listener();
    return fakeIPty();
  };
  const server = http.createServer();
  try {
    live.backend = createBackend(server, { staticDir: null });
    assert.equal(calls.length, 0, 'auto-resume waits until the HTTP listener is bound');
    const bootSession = live.backend.getSession('boot-picked');
    assert.ok(bootSession, 'the picked project has a session');
    assert.equal(bootSession.state, STATES.DORMANT, 'the picked session waits dormant for boot auto-resume');
    const holdBootResumePrompt = bootSession.holdResumePromptForNextStart.bind(bootSession);
    const isPicked = { forBootResume: false };
    bootSession.holdResumePromptForNextStart = (prompt) => {
      isPicked.forBootResume = true;
      holdBootResumePrompt(prompt);
    };
    const startBootSession = bootSession.start.bind(bootSession);
    const firstSpawn = new Promise<void>((resolve, reject) => {
      spawnListeners.push(resolve);
      bootSession.start = (options) => startBootSession(options).then(() => {
        if (calls.length === 0) reject(new Error('boot auto-resume start settled without spawning'));
      }, (error: unknown) => {
        reject(error);
        throw error;
      });
    });

    const port = await listenOnLoopback(server);
    assert.ok(isPicked.forBootResume, 'boot auto-resume picks the session once the listener is bound');
    await firstSpawn;
    assert.equal(calls.length, 1, 'boot auto-resume spawns the picked session once');

    const settingsIndex = calls[0].args.indexOf('--settings');
    assert.notEqual(settingsIndex, -1, 'auto-resume spawn includes injected settings');
    const settingsPath = calls[0].args[settingsIndex + 1];
    const settingsText = fs.readFileSync(settingsPath, 'utf8');
    const hookPort = Number(settingsText.match(/http:\/\/127\.0\.0\.1:(\d+)\/hook\/boot-picked\/stop/)?.[1]);
    assert.notEqual(hookPort, port, 'sessions post hooks to their own listener, never the dashboard port');
    assert.equal((await fetch(`http://127.0.0.1:${hookPort}/control-token`)).status, 404);
    const resumeIndex = calls[0].args.indexOf('--resume');
    assert.notEqual(resumeIndex, -1, 'auto-resume keeps the resume argument');
    assert.equal(calls[0].args[resumeIndex + 1], resumeSessionId);
    assert.ok(!calls[0].args.includes(AUTO_CONTINUE_PROMPT), 'the continue note is never a typed launch prompt');
    const resumeNoteUrl = settingsText.match(/http:\/\/127\.0\.0\.1:\d+\/hook\/boot-picked\/resumenote\?t=[0-9a-f]+/)?.[0] ?? '';
    assert.notEqual(resumeNoteUrl, '', 'settings carry the resumenote rewake hook');
    assert.equal(await resumeNoteFrom(resumeNoteUrl), AUTO_CONTINUE_PROMPT, 'the rewake hook fetches the continue note');
    assert.equal(await resumeNoteFrom(resumeNoteUrl), undefined, 'a later SessionStart does not repeat it');
  } finally {
    if (live.backend) await settleBackendShutdown(live.backend);
    if (server.listening) await closeServer(server);
    pty.spawn = originalSpawn;
    if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('createBackend shutdown removes pending boot listeners before listen', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-autoresume-cfg-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-autoresume-proj-'));
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    autoResume: true,
    checkForUpdates: false,
    projects: [{
      id: 'boot-picked',
      name: 'boot-picked',
      path: projectDir,
      wasActive: true,
      resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5',
    }],
    teams: [],
    repoRoots: [],
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  const originalSpawn = pty.spawn;
  const live: { backend: ReturnType<typeof createBackend> | null } = { backend: null };
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  pty.spawn = () => fakeIPty();
  const server = http.createServer();
  try {
    const listenersBeforeBackend = server.listenerCount('listening');
    live.backend = createBackend(server, { staticDir: null });
    assert.equal(server.listenerCount('listening'), listenersBeforeBackend + 4);
    await settleBackendShutdown(live.backend);
    live.backend = null;
    assert.equal(server.listenerCount('listening'), listenersBeforeBackend);
  } finally {
    if (live.backend) await settleBackendShutdown(live.backend);
    if (server.listening) await closeServer(server);
    pty.spawn = originalSpawn;
    if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

function restartableSession(id: string, killCalls: string[][]): Session {
  return new Session({
    id,
    name: id,
    path: process.cwd(),
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: () => fakePty(),
    killProc: (args, _opts, cb) => { killCalls.push(args); cb(null, '', ''); },
  });
}

function wireWasActive(sess: Session, store: ConfigStore): boolean[] {
  const last: { persisted: boolean | null } = { persisted: null };
  const writes: boolean[] = [];
  sess.on('state-change', ({ to, event }) => {
    const next = decideWasActiveFlip(to, event, sess.pendingRestart);
    if (next === null || next === last.persisted) return;
    last.persisted = next;
    writes.push(next);
    persistSessionField(store, store.config, sess.id, 'wasActive', next);
  });
  return writes;
}

test('forceRestart never persists wasActive:false during its transient kill-then-respawn window', async () => {
  await asWin32(async () => {
    await withStoreAsync({ projects: [{ id: 'fr1', name: 'fr1', path: 'C:/fr1' }] }, async (store, p) => {
      const killCalls: string[][] = [];
      const sess = restartableSession('fr1', killCalls);
      const writes = wireWasActive(sess, store);
      try {
        await sess.start();
        assert.deepEqual(writes, [true]);
        await store.idle();
        assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).projects[0].wasActive, true);

        sess.state = STATES.RUNNING;

        sess.forceRestart();
        assert.equal(sess.state, STATES.DONE);
        assert.equal(sess.pendingRestart, true, 'restart is pending across the kill');
        assert.deepEqual(writes, [true], 'the transient user_kill/DONE was NOT persisted as false');
        await store.idle();
        assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).projects[0].wasActive, true, 'still true on disk mid-restart');

        await sess._handlePtyExit(0, null);
        assert.equal(sess.pendingRestart, false);
        await waitFor(() => sess.ptyProcess !== null, 'the agent respawned after the kill');

        assert.deepEqual(writes, [true], 'never flipped false across the whole restart cycle');
        await store.idle();
        assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).projects[0].wasActive, true);
      } finally {
        if (sess._killPollTimer) clearTimeout(sess._killPollTimer);
        sess.destroy();
      }
    });
  });
});

test('finishing a live agent runs merge-and-reset once its process exits, and an agent that already exited finishes at once', async () => {
  const sess = restartableSession('finish1', []);
  try {
    await sess.start();
    sess.state = STATES.IDLE;
    assert.deepEqual(sess.finishAndMerge(), { ok: true, pending: true });
    await sess._handlePtyExit(0, null);
    await waitFor(() => sess.state === STATES.DORMANT, 'reset to dormant after the exit');

    await sess.start();
    await sess._handlePtyExit(0, null);
    assert.deepEqual(sess.finishAndMerge(), { ok: true });
    await waitFor(() => sess.state === STATES.DORMANT, 'reset to dormant without waiting for an exit');
  } finally {
    sess.destroy();
  }
});

function wireToStore(session: Session, store: ConfigStore): void {
  createSessionEventWiring({
    configStore: store, config: store.config, recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: () => {},
    telegramChannel: { noteStateChange: () => {}, recheck: () => {} },
    notificationManager: { acknowledge: () => {}, trigger: () => {}, noteOperatorActivity: () => {} },
    attachSessionPrLink: () => {}, closeSessionDataClients: () => {},
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  })(session);
}

async function resumePromptAfter(drive: (session: Session) => void): Promise<string | null> {
  return withStoreAsync({ projects: [{ id: 'turn', name: 'turn', path: process.cwd() }] }, async (store, configPath) => {
    const session = new Session({ id: 'turn', name: 'turn', path: process.cwd() });
    wireToStore(session, store);
    try {
      session.transition('user_start');
      session.transition('spawn_success', { spawnCwdExists: true });
      session.transition('first_output');
      session.transition('new_output');
      drive(session);
      await store.idle();
      return resumePromptFor(JSON.parse(fs.readFileSync(configPath, 'utf8')).projects[0]);
    } finally {
      session.destroy();
      await store.idle();
    }
  });
}

test('a session restarted while its agent waits on a question it was asked mid-turn is still told to continue', async () => {
  const resumePrompt = await resumePromptAfter((session) => {
    session.ingestHookSignal({ signal: 'awaiting-input', source: 'hook', event: 'PermissionRequest', promptKind: 'permission', promptToolName: ASK_USER_QUESTION_TOOL_NAME, ts: Date.now() });
    assert.equal(session.state, STATES.WAITING);
    session.transition('user_dismiss');
    assert.equal(session.state, STATES.RUNNING);
  });
  assert.equal(resumePrompt, AUTO_CONTINUE_PROMPT);
});

test('a session whose turn ended on a proposed plan resumes without the continue prompt', async () => {
  const resumePrompt = await resumePromptAfter((session) => {
    session.emit('hook-event', { event: 'Stop', payload: {} });
    session.ingestHookSignal({ signal: 'awaiting-input', source: 'hook', event: 'Stop', promptKind: 'plan', ts: Date.now() });
    assert.equal(session.state, STATES.WAITING);
  });
  assert.equal(resumePrompt, null);
});

test('a genuine kill (not a restart) still persists wasActive:false', async () => {
  await asWin32(async () => {
    await withStoreAsync({ projects: [{ id: 'fr2', name: 'fr2', path: 'C:/fr2' }] }, async (store, p) => {
      const killCalls: string[][] = [];
      const sess = restartableSession('fr2', killCalls);
      const writes = wireWasActive(sess, store);
      try {
        await sess.start();
        sess.state = STATES.RUNNING;
        sess.killSession();
        assert.equal(sess.pendingRestart, false);
        assert.deepEqual(writes, [true, false], 'an intentional kill still clears wasActive');
        await store.idle();
        assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).projects[0].wasActive, false);
      } finally {
        if (sess._killPollTimer) clearTimeout(sess._killPollTimer);
        sess.destroy();
      }
    });
  });
});

test('a snoozed session stays dormant through its own exit, keeps its conversation, and persists wasActive:false', async () => {
  await asWin32(async () => {
    await withStoreAsync({ projects: [{ id: 'sz1', name: 'sz1', path: 'C:/sz1' }] }, async (store, p) => {
      const sess = restartableSession('sz1', []);
      const writes = wireWasActive(sess, store);
      try {
        await sess.start();
        sess.state = STATES.RUNNING;
        assert.deepEqual(sess.snooze('operator'), { ok: false, reason: 'no-conversation' });
        assert.equal(sess.state, STATES.RUNNING);

        sess.setResumeConversation('conv-snooze-1234');
        assert.deepEqual(sess.snooze('operator'), { ok: true });
        assert.equal(sess.state, STATES.DORMANT);
        await sess._handlePtyExit(0, null);
        assert.equal(sess.state, STATES.DORMANT);
        assert.equal(sess.resumeSessionId, 'conv-snooze-1234');
        assert.deepEqual(writes, [true, false]);
        await store.idle();
        assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).projects[0].wasActive, false);
      } finally {
        if (sess._killPollTimer) clearTimeout(sess._killPollTimer);
        sess.destroy();
      }
    });
  });
});

test('createBackend shutdown stops the race settle check, so a race is never judged on sessions the shutdown destroyed', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-race-shutdown-cfg-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-race-shutdown-proj-'));
  const cfgPath = path.join(cfgDir, 'config.json');
  const raceFile = path.join(String(process.env.GLIMMERVOID_HOME), 'races', 'shutdown-race.json');
  const setup = { agent: 'claude-code', model: null, options: [], instructions: '' };
  fs.mkdirSync(path.dirname(raceFile), { recursive: true });
  fs.writeFileSync(raceFile, JSON.stringify({
    id: 'shutdown-race',
    spec: {
      version: 1, title: 'Shutdown race', prompt: 'Do the thing.', repoPath: projectDir,
      contestants: [{ id: 'first', label: 'First', setup }, { id: 'second', label: 'Second', setup }],
      judge: null,
    },
    startSha: '0'.repeat(40),
    baseBranch: 'main',
    createdAt: Date.now(),
    sessionIdByContestant: { first: 'racer-first', second: 'racer-second' },
  }), 'utf8');
  fs.writeFileSync(cfgPath, JSON.stringify({
    autoResume: false,
    checkForUpdates: false,
    projects: ['racer-first', 'racer-second'].map((id) => ({ id, name: id, path: projectDir, raceId: 'shutdown-race' })),
    teams: [],
    repoRoots: [],
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const armedSettleChecks = new Set<unknown>();
  const live: { backend: ReturnType<typeof createBackend> | null } = { backend: null };
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  globalThis.setInterval = ((callback: () => void, delayMs?: number, ...rest: unknown[]) => {
    const handle = originalSetInterval(callback, delayMs, ...rest);
    if (delayMs === 15_000) armedSettleChecks.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    armedSettleChecks.delete(handle);
    originalClearInterval(handle);
  }) as typeof clearInterval;
  const server = http.createServer();
  try {
    live.backend = createBackend(server, { staticDir: null });
    await waitFor(() => armedSettleChecks.size > 0, 'the race settle check is armed', 5000);
    await settleBackendShutdown(live.backend);
    live.backend = createBackend(server, { staticDir: null });
    await settleBackendShutdown(live.backend);
    live.backend = null;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(armedSettleChecks.size, 0);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    for (const handle of armedSettleChecks) originalClearInterval(handle as Parameters<typeof clearInterval>[0]);
    if (live.backend) await settleBackendShutdown(live.backend);
    if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
    fs.rmSync(raceFile, { force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('a session keeps its agent done lines across a server restart, reading only the well-formed lines it saved, each with a command', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-done-restart-cfg-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-done-restart-proj-'));
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ autoResume: false, checkForUpdates: false, projects: [{ id: 'done-restart', name: 'done-restart', path: projectDir, agentDoneLines: [{ text: 'a line from a newer build', command: 'npm test', timeoutMs: 5000 }, { text: '' }, { text: 'a line saved before commands were required' }] }], teams: [], repoRoots: [] }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  const originalSpawn = pty.spawn;
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  pty.spawn = () => fakeIPty();
  const liveBackends = new Set<ReturnType<typeof createBackend>>();
  const bootBackend = () => { const backend = createBackend(http.createServer(), { staticDir: null }); liveBackends.add(backend); return backend; };
  const shutDown = async (backend: ReturnType<typeof createBackend>) => { liveBackends.delete(backend); await settleBackendShutdown(backend); };
  const savedProject = () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')).projects[0];
  try {
    const before = bootBackend();
    const session = before.getSession('done-restart');
    assert.ok(session);
    assert.deepEqual(session.agentDoneLines, [{ text: 'a line from a newer build', command: 'npm test' }]);
    session.setAgentDoneLines([{ text: 'login tests pass', command: 'npm test -- login' }, { text: 'lint passes', command: 'npm run lint' }]);
    await shutDown(before);
    assert.equal(savedProject().agentDoneLines?.length, 2);
    const after = bootBackend();
    const restored = after.getSession('done-restart');
    assert.deepEqual(restored?.agentDoneLines, [{ text: 'login tests pass', command: 'npm test -- login' }, { text: 'lint passes', command: 'npm run lint' }]);
  } finally {
    for (const backend of liveBackends) await settleBackendShutdown(backend);
    pty.spawn = originalSpawn;
    if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
