import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBackend, startBackendLinks } from '../server/backend/backend.ts';
import { createBackendWatchBridge } from '../server/watch/watch-bridge-wiring.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef';

async function withWatchBackend(
  watchBridgeConfig: Record<string, unknown>,
  run: (backend: ReturnType<typeof createBackend>) => Promise<void>,
): Promise<void> {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-watch-wiring-'));
  const configPath = path.join(tempDirectory, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    port: 0,
    projects: [],
    repoRoots: [],
    watchBridge: watchBridgeConfig,
  }, null, 2), 'utf8');
  const previousConfig = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  const remoteServer = await startBackendLinks(backend);
  try {
    await run(backend);
  } finally {
    await settleBackendShutdown(backend);
    await closeServer(remoteServer);
    await closeServer(server);
    if (previousConfig === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfig !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfig;
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

test('backend starts and stops the watch bridge listener when enabled in config.json', async () => {
  await withWatchBackend(
    { enabled: true, port: 18785, bindHost: '127.0.0.1', token: TEST_TOKEN },
    async (backend) => {
      const boundPort = await backend.watchBridge.start();
      assert.equal(boundPort, 18785);
      assert.equal(backend.watchBridge.boundPort(), 18785);

      const unauth = await fetch(`http://127.0.0.1:${boundPort}/watch/status`);
      assert.equal(unauth.status, 401);

      const dashboard = await fetch(`http://127.0.0.1:${boundPort}/control-token`, {
        headers: { 'X-Watch-Token': TEST_TOKEN },
      });
      assert.equal(dashboard.status, 404);

      const statusResponse = await fetch(`http://127.0.0.1:${boundPort}/watch/status?limit=8`, {
        headers: { 'X-Watch-Token': TEST_TOKEN },
      });
      assert.equal(statusResponse.status, 200);
      const body = await statusResponse.text();
      assert.match(body, /^protocol=2\nstatus=ok\n/);
      assert.match(body, /end=1\n$/);
    },
  );
});

test('backend does not bind a watch bridge listener when watchBridge.enabled is false', async () => {
  await withWatchBackend(
    { enabled: false, port: 18786, bindHost: '127.0.0.1', token: TEST_TOKEN },
    async (backend) => {
      await backend.watchBridge.start();
      assert.equal(backend.watchBridge.boundPort(), null);
      assert.equal(backend.watchBridge.state(), 'stopped');
    },
  );
});

function makeToneBody(byteLength: number): Uint8Array<ArrayBuffer> {
  const buffer = Buffer.alloc(byteLength);
  for (let offset = 0; offset + 1 < byteLength; offset += 2) {
    buffer.writeInt16LE((offset / 2) % 4 < 2 ? 4000 : -4000, offset);
  }
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return copy;
}

test('watch bridge wiring answers local held approvals with tagTokenOf, aliases long linked IDs, and surfaces linked failures', async () => {
  const answeredLocally: Array<{ askId: string; answers: Record<string, string> }> = [];
  const localSession = {
    id: 'local-wait',
    name: 'Local Wait',
    refocusTaskTitle: 'Local Wait',
    state: 'WAITING' as const,
    agentId: 'antigravity',
    _conversationApproval: {
      requestId: 'ask-local-1',
      kind: 'question' as const,
      summary: 'Proceed?',
      isSummaryTruncated: false,
      questions: [{ question: 'Proceed?', header: 'Proceed', multiSelect: false, options: [{ label: 'Allow', description: '', preview: '' }, { label: 'Deny', description: '', preview: '' }] }],
    },
    noteOperatorChatSend() {},
    noteOperatorDraft() {},
    deliver: () => ({ ok: true as const, kind: 'pasted' as const }),
    answerConversationApproval(askId: string, answers: Record<string, string>) {
      answeredLocally.push({ askId, answers });
      return true;
    },
  };

  const longMachineId = 'very-long-headless-worker-box-01';
  const longRemoteSessionId = '12345678-1234-1234-1234-123456789abc';
  const remoteReplies: Array<{ sessionId: string; text: string; askToken: string | null }> = [];
  const machines = {
    childMachines: {
      views: () => [{
        entry: { id: longMachineId, name: 'Worker', url: 'http://127.0.0.1:1', wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
        state: 'connected' as const,
        reason: null,
        isPartial: false,
        problem: null,
        failedSleep: null,
        info: null,
        sessions: [],
      }],
      ensureUp: async () => null,
      replyToSession: async (_machineId: string, sessionId: string, reply: { text: string; askToken: string | null }) => {
        remoteReplies.push({ sessionId, text: reply.text, askToken: reply.askToken });
        return { kind: 'answered' as const, status: 200, reply: { kind: 'ended' as const } };
      },
    },
    snapshotMessage: () => ({
      type: 'machines-snapshot' as const,
      homeRepositories: [],
      machines: [{
        machine: { id: longMachineId, name: 'Worker', state: 'connected' as const, reason: null, isPartial: false, canWake: false, liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null },
        sessions: [{
          id: longRemoteSessionId,
          name: 'Remote Task',
          projectKey: 'proj',
          repositoryKey: 'repo',
          projectName: 'repo',
          state: 'WAITING' as const,
          agent: 'codex',
          activeAgents: 0,
          hasLivePty: true,
          betweenTurns: false,
          lastActivityAt: 0,
          unseenOutcome: null,
          alertNote: null,
          needsOperator: true,
          alert: null,
          hasActiveAgents: false,
          lastWorkedAt: 0,
          heldAskId: 'ask-remote-1',
          parentSessionId: null,
          childStopReason: null,
        }],
      }],
    }),
  };

  const bridge = createBackendWatchBridge({
    readConfig: () => ({ enabled: true, port: 18787, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    occupiedPorts: () => [],
    sessions: new Map([['local-wait', localSession]]),
    machines,
    transcribe: async () => ({ text: 'Allow' }),
    logger: { log() {}, warn() {}, error() {} },
  });

  const port = await bridge.start();
  assert.equal(port, 18787);
  try {
    const statusText = await (await fetch(`http://127.0.0.1:${port}/watch/status?limit=8`, {
      headers: { 'X-Watch-Token': TEST_TOKEN },
    })).text();
    const aliasMatch = statusText.match(/s\d_id=(w:[0-9a-f]{16})\n/);
    assert.ok(aliasMatch, `expected aliased <=64-char id in:\n${statusText}`);

    const localVoice = await fetch(`http://127.0.0.1:${port}/watch/voice?session=local-wait`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(4000),
    });
    assert.equal(localVoice.status, 200);
    assert.deepEqual(answeredLocally, [{ askId: 'ask-local-1', answers: { 'Proceed?': 'Allow' } }]);

    const remoteVoice = await fetch(`http://127.0.0.1:${port}/watch/voice?session=${aliasMatch[1]}`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(4000),
    });
    assert.equal(remoteVoice.status, 503);
    assert.match(await remoteVoice.text(), /status=error\nerror=That session has ended\.\nend=1\n$/);
    assert.equal(remoteReplies.length, 1);
    assert.equal(remoteReplies[0].sessionId, longRemoteSessionId);
    assert.match(remoteReplies[0].askToken ?? '', /^[0-9a-f]{8}$/);
  } finally {
    await bridge.stop();
  }
});
