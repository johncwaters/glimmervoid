import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { GlimmervoidConfig } from '../server/config-store.ts';
import type { ControlHandlerDeps } from '../server/control-handlers.ts';
import type { ControlMessageRecord } from '../server/core/control-replay-core.ts';
import type { Session } from '../session/sessions.ts';
import { connectControl, controlDeps, createControlServer, testConfigStore } from './helpers/control-harness.ts';
import { STATES } from '../shared/states.ts';
import { plainSession } from './helpers/fake-session.ts';

interface ResumeFrame {
  type: string;
  id?: string;
  ok?: boolean;
  message?: string;
  resumeSessionId?: string | null;
}

function harness(
  sessions: Map<string, Session>,
  config: GlimmervoidConfig,
  agentSessions = new Map<string, Session>(),
  extraDeps: Partial<ControlHandlerDeps> = {},
) {
  const broadcasts: ControlMessageRecord[] = [];
  const saveCalls: number[] = [];
  const server = createControlServer(controlDeps(config, {
    sessions,
    agentSessions,
    configStore: testConfigStore(config, { onSave: () => saveCalls.push(1) }),
    broadcastControl: (message) => { broadcasts.push(message); },
    ...extraDeps,
  }));
  const connection = connectControl<ResumeFrame>(server);
  connection.sent.length = 0;
  return { send: connection.send, sent: connection.sent, broadcasts, saveCalls };
}

test('resume-conversation persists the id, sets it on the session and acks without a session-resume broadcast', () => {
  const s = plainSession('p1');
  const cfg: GlimmervoidConfig = { projects: [{ id: 'p1', name: 'p1', path: 'C:/repo' }] };
  const h = harness(new Map([['p1', s]]), cfg);

  h.send({ type: 'resume-conversation', id: 'p1', conversationId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' });

  assert.equal(cfg.projects[0].resumeSessionId, '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5', 'persisted on project record');
  assert.equal(s.resumeSessionId, '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5', 'set on live session');
  assert.equal(h.broadcasts.some((m) => m.type === 'session-resume'), false);
  const ack = h.sent.find((m) => m.type === 'resume-conversation-ack');
  assert.ok(ack && ack.ok === true, 'acked ok');
});

test('resume-conversation refuses a conversation another live or spawned session holds', () => {
  const heldConversation = '33333333-3333-4333-8333-333333333333';
  const focusSession = plainSession('focus');
  focusSession.setResumeConversation(heldConversation);
  const studioMain = plainSession('main');
  const cfg: GlimmervoidConfig = { projects: [{ id: 'focus', name: 'focus', path: 'C:/repo', resumeSessionId: heldConversation }, { id: 'main', name: 'main', path: 'C:/repo' }] };
  const h = harness(new Map([['focus', focusSession], ['main', studioMain]]), cfg);

  h.send({ type: 'resume-conversation', id: 'main', conversationId: heldConversation, requestId: 'r1' });

  assert.equal(studioMain.resumeSessionId, null);
  assert.equal('resumeSessionId' in cfg.projects[1], false);
  const ack = h.sent.find((m) => m.type === 'resume-conversation-ack');
  assert.equal(ack?.ok, false);
  assert.match(String((ack as { error?: string } | undefined)?.error ?? ''), /belongs to the session "focus"/);

  const spawnedHarness = harness(new Map([['main', studioMain]]), cfg, new Map([['focus', focusSession]]));
  spawnedHarness.send({ type: 'resume-conversation', id: 'main', conversationId: heldConversation, requestId: 'r2' });
  assert.equal(studioMain.resumeSessionId, null, 'a running spawned session holds its conversation too');
});

test('force-restart into an earlier conversation keeps the pick when the old agent reports its own conversation before exiting', () => {
  const runningConversation = '11111111-1111-4111-8111-111111111111';
  const earlierConversation = '22222222-2222-4222-8222-222222222222';
  const s = plainSession('p1');
  s.setResumeConversation(runningConversation);
  s.state = STATES.RUNNING;
  const cfg: GlimmervoidConfig = { projects: [{ id: 'p1', name: 'p1', path: 'C:/repo', resumeSessionId: runningConversation }] };
  const h = harness(new Map([['p1', s]]), cfg);

  h.send({ type: 'force-restart', id: 'p1', conversationId: earlierConversation });
  s.ingestHookSignal({ signal: 'ready', source: 'hook', ts: Date.now(), payload: { session_id: runningConversation } });

  assert.equal(s.resumeSessionId, earlierConversation);
  assert.equal(cfg.projects[0].resumeSessionId, earlierConversation);
});

const EARLIER_CONVERSATION = '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5';

interface AddSessionReply {
  type: string;
  requestId?: string;
  ok?: boolean;
  error?: string | null;
  sessionId?: string;
}

async function withAddSessionFolders(run: (folders: { repo: string; claudeConfigDir: string }) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-control-add-resume-'));
  const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const repo = path.join(root, 'repo');
  const claudeConfigDir = path.join(root, 'claude');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  try {
    await run({ repo, claudeConfigDir });
  } finally {
    if (previousClaudeConfigDir == null) delete process.env.CLAUDE_CONFIG_DIR;
    if (previousClaudeConfigDir != null) process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function addSession(
  config: GlimmervoidConfig,
  message: Record<string, unknown>,
  held: { sessions?: Map<string, Session>; agentSessions?: Map<string, Session>; listAllSessions?: () => Session[] } = {},
): Promise<AddSessionReply | undefined> {
  const server = createControlServer(controlDeps(config, { ...held, generateProjectId: () => 'dddddddd-resumed' }));
  const connection = connectControl<AddSessionReply>(server);
  connection.send({ type: 'add-session', requestId: 'a1', name: 'resumed', ...message });
  for (let attempt = 0; attempt < 20; attempt++) {
    const reply = connection.sent.find((frame) => frame.requestId === 'a1');
    if (reply) return reply;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return undefined;
}

test('add-session with a conversation id found in another project folder persists it on the new project', async () => {
  await withAddSessionFolders(async ({ repo, claudeConfigDir }) => {
    const otherFolder = path.join(claudeConfigDir, 'projects', 'C--some-other-checkout');
    fs.mkdirSync(otherFolder);
    fs.writeFileSync(path.join(otherFolder, `${EARLIER_CONVERSATION}.jsonl`), '', 'utf8');
    const cfg: GlimmervoidConfig = { projects: [] };

    const reply = await addSession(cfg, { path: repo, resumeSessionId: `  ${EARLIER_CONVERSATION}  ` });

    assert.equal(typeof (reply as { appliedSeq?: unknown } | undefined)?.appliedSeq, 'number');
    assert.ok(((reply as { appliedSeq?: number } | undefined)?.appliedSeq ?? 0) > 0);
    assert.deepEqual({ ...reply, appliedSeq: 0 }, { type: 'add-session-result', requestId: 'a1', ok: true, error: null, sessionId: 'dddddddd-resumed', appliedSeq: 0 });
    assert.equal(cfg.projects[0]?.resumeSessionId, EARLIER_CONVERSATION);
  });
});

test('add-session without a conversation id leaves the new project without one, and saves no run settings the message carries', async () => {
  await withAddSessionFolders(async ({ repo }) => {
    const cfg: GlimmervoidConfig = { projects: [] };

    const reply = await addSession(cfg, { path: repo, resumeSessionId: '   ', runSettings: { resumeSessionId: '--dangerously-skip-permissions', baseBranch: 'from-the-wire' } });

    assert.equal(reply?.ok, true);
    assert.equal('resumeSessionId' in (cfg.projects[0] ?? {}), false);
    assert.equal('baseBranch' in (cfg.projects[0] ?? {}), false);
  });
});

test('add-session refuses a malformed conversation id', async () => {
  await withAddSessionFolders(async ({ repo }) => {
    const cfg: GlimmervoidConfig = { projects: [] };

    const reply = await addSession(cfg, { path: repo, resumeSessionId: '--dangerously-skip-permissions' });

    assert.equal(reply?.ok, false);
    assert.equal(reply?.error, 'Invalid conversation id');
    assert.equal(cfg.projects.length, 0);
  });
});

test('add-session refuses a conversation id for a shell session', async () => {
  await withAddSessionFolders(async ({ repo }) => {
    const cfg: GlimmervoidConfig = { projects: [] };

    const reply = await addSession(cfg, { path: repo, agent: 'shell', resumeSessionId: EARLIER_CONVERSATION });

    assert.equal(reply?.ok, false);
    assert.match(String(reply?.error), /cannot resume a conversation/);
    assert.equal(cfg.projects.length, 0);
  });
});

test('add-session refuses a Claude conversation id that has no transcript under any project folder', async () => {
  await withAddSessionFolders(async ({ repo, claudeConfigDir }) => {
    fs.mkdirSync(path.join(claudeConfigDir, 'projects', 'C--unrelated'));
    const cfg: GlimmervoidConfig = { projects: [] };

    const reply = await addSession(cfg, { path: repo, resumeSessionId: EARLIER_CONVERSATION });

    assert.equal(reply?.ok, false);
    assert.match(String(reply?.error), new RegExp(`No conversation ${EARLIER_CONVERSATION} was found under`));
    assert.equal(cfg.projects.length, 0);
  });
});

test('add-session refuses a conversation another live or spawned session holds', async () => {
  await withAddSessionFolders(async ({ repo, claudeConfigDir }) => {
    const savedFolder = path.join(claudeConfigDir, 'projects', 'C--saved');
    fs.mkdirSync(savedFolder);
    fs.writeFileSync(path.join(savedFolder, `${EARLIER_CONVERSATION}.jsonl`), '', 'utf8');
    const holder = plainSession('holder');
    holder.setResumeConversation(EARLIER_CONVERSATION);
    const holders = new Map([['holder', holder]]);
    for (const held of [{ sessions: holders }, { agentSessions: holders }]) {
      const cfg: GlimmervoidConfig = { projects: [] };

      const reply = await addSession(cfg, { path: repo, resumeSessionId: EARLIER_CONVERSATION }, held);

      assert.equal(reply?.ok, false);
      assert.match(String(reply?.error), /belongs to the session "holder"/);
      assert.equal(cfg.projects.length, 0);
    }
  });
});

test('add-session and resume-conversation refuse a conversation held by a lane session', async () => {
  await withAddSessionFolders(async ({ repo, claudeConfigDir }) => {
    const savedFolder = path.join(claudeConfigDir, 'projects', 'C--saved');
    fs.mkdirSync(savedFolder);
    fs.writeFileSync(path.join(savedFolder, `${EARLIER_CONVERSATION}.jsonl`), '', 'utf8');
    const laneHolder = plainSession('review-lane');
    laneHolder.setResumeConversation(EARLIER_CONVERSATION);
    const studioMain = plainSession('main');
    const resumeConfig: GlimmervoidConfig = { projects: [{ id: 'main', name: 'main', path: repo }] };
    const resumeHarness = harness(new Map([['main', studioMain]]), resumeConfig, new Map(), {
      listAllSessions: () => [studioMain, laneHolder],
    });

    resumeHarness.send({ type: 'resume-conversation', id: 'main', conversationId: EARLIER_CONVERSATION, requestId: 'r-lane' });

    assert.equal(studioMain.resumeSessionId, null);
    assert.equal('resumeSessionId' in resumeConfig.projects[0], false);
    const resumeAck = resumeHarness.sent.find((frame) => frame.type === 'resume-conversation-ack');
    assert.equal(resumeAck?.ok, false);
    assert.match(String((resumeAck as { error?: string } | undefined)?.error ?? ''), /belongs to the session "review-lane"/);

    const addConfig: GlimmervoidConfig = { projects: [] };
    const addReply = await addSession(addConfig, { path: repo, resumeSessionId: EARLIER_CONVERSATION }, {
      listAllSessions: () => [laneHolder],
    });

    assert.equal(addReply?.ok, false);
    assert.match(String(addReply?.error), /belongs to the session "review-lane"/);
    assert.equal(addConfig.projects.length, 0);
  });
});
