import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import NodeWebSocket from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';

const TYPED_VALUE = 'zq87-typed-value';
const PAST_RESEND_BOUND_MS = 16_000;
const PAST_LEDGER_MS = 3_600_000;
const NO_ANSWER_MS = 3000;

function waitUntil(isDone: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (!isDone()) return;
      clearInterval(poll);
      resolve();
    }, 10);
  });
}

async function startServer() {
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  return { server, backend };
}

async function stopServer({ server, backend }: Awaited<ReturnType<typeof startServer>>): Promise<void> {
  await settleBackendShutdown(backend);
  server.closeAllConnections();
  await closeServer(server);
}

test('a secret answer is refused in fixed words when unreadable, and no request is run again after a sleep or a server restart', { timeout: 20_000 }, async (testContext) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-secret-decision-'));
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projects: [], teams: [], repoRoots: [] }), 'utf8');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  let running = await startServer();
  let dashboardOrigin = `http://127.0.0.1:${boundPort(running.server)}`;
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const sentDecisions: string[] = [];
  let isServerSilent = false;
  const sentBoardCreates: string[] = [];
  let clockOffsetMs = 0;
  let isClientDeaf = false;
  let hasServerCreatedBoard = false;
  let beforeResendArrives = () => {};
  const previousGlobals = { location: Reflect.get(globalThis, 'location'), fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  Object.assign(globalThis, {
    location: new URL(`${dashboardOrigin}/`),
    fetch: (input: string, init?: RequestInit) => realFetch(new URL(input, dashboardOrigin), { ...init, headers: { origin: dashboardOrigin } }),
    WebSocket: class extends NodeWebSocket {
      constructor(url: string) {
        super(url, { origin: dashboardOrigin });
        this.on('error', () => {});
      }

      override send(frame: string): void {
        if (JSON.parse(frame).type === 'whiteboard-create') sentBoardCreates.push(frame);
        if (sentBoardCreates.length === 2) beforeResendArrives();
        const isDecision = JSON.parse(frame).type === 'secret-decision';
        if (isDecision) sentDecisions.push(frame);
        if (!isDecision || !isServerSilent) super.send(frame);
      }

      override emit(eventName: string | symbol, ...details: unknown[]): boolean {
        if (eventName !== 'message' || !isClientDeaf) return super.emit(eventName, ...details);
        if (String(details[0]).includes('whiteboard-result')) hasServerCreatedBoard = true;
        return true;
      }
    },
  });
  Date.now = () => realNow() + clockOffsetMs;
  const control = await import('../public/control-ws.ts');
  const { requestSecretDecision, secretDecisionTimeoutMs } = await import('../public/state/secret-decision-request.ts');
  testContext.after(async () => {
    control.abandonControlSocket();
    Date.now = realNow;
    Object.assign(globalThis, previousGlobals);
    await stopServer(running);
    if (previousConfigPath == null) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath != null) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  let openedSocketCount = 0;
  control.onControlSocketChange((change) => {
    if (change === 'opened') openedSocketCount += 1;
  });
  control.connectControl();
  await waitUntil(() => openedSocketCount === 1);
  const answerSaving = (value: string) => {
    const decision = { id: 'no-such-session', choice: 'allow-once' as const, names: ['HARNESS_KEY'], newValuesByName: { HARNESS_KEY: value } };
    const answer = requestSecretDecision('secret-decision', decision, { timeoutMs: secretDecisionTimeoutMs(decision) }).catch((error: Error) => error);
    return Promise.race([answer, new Promise<Error>((resolve) => { setTimeout(() => resolve(new Error('no answer')), NO_ANSWER_MS); })]);
  };

  const unreadable = await answerSaving(TYPED_VALUE.repeat(10_000));
  assert.ok(!(unreadable instanceof Error) && unreadable.type === 'session-action-result', 'the unreadable answer got no reply of its own');
  assert.equal(unreadable.error, 'The server could not read this answer. A value may be too long to save.');

  sentDecisions.length = 0;
  isServerSilent = true;
  const slowSave = answerSaving(TYPED_VALUE);
  await waitUntil(() => sentDecisions.length === 1);
  clockOffsetMs = PAST_RESEND_BOUND_MS;
  control.replaceControlSocket();
  await waitUntil(() => openedSocketCount === 2);
  const dropped = await slowSave;
  assert.equal(dropped instanceof Error ? dropped.message : 'answered', control.ANSWER_UNKNOWN_TEXT);
  assert.equal(sentDecisions.length, 1);

  for (const sleepPoint of ['before the resend', 'before the resend arrives'] as const) {
    sentBoardCreates.length = 0;
    hasServerCreatedBoard = false;
    isClientDeaf = true;
    const boardCreate = control.sendControlRequest('whiteboard-create', { title: `Made once, ${sleepPoint}` }).then(() => 'answered', (error: Error) => error.message);
    await waitUntil(() => hasServerCreatedBoard);
    isClientDeaf = false;
    if (sleepPoint === 'before the resend') clockOffsetMs += PAST_LEDGER_MS;
    if (sleepPoint === 'before the resend arrives') beforeResendArrives = () => { clockOffsetMs += PAST_LEDGER_MS; };
    control.replaceControlSocket();
    await waitUntil(() => sentBoardCreates.length === 2);
    assert.equal(await boardCreate, 'answered', `sleep ${sleepPoint}: the kept reply answers the resend`);
  }

  sentBoardCreates.length = 0;
  hasServerCreatedBoard = false;
  beforeResendArrives = () => {};
  isClientDeaf = true;
  const boardCreate = control.sendControlRequest('whiteboard-create', { title: 'Made once, restart' }).then(() => 'answered', (error: Error) => error.message);
  await waitUntil(() => hasServerCreatedBoard);
  await stopServer(running);
  running = await startServer();
  isClientDeaf = false;
  dashboardOrigin = `http://127.0.0.1:${boundPort(running.server)}`;
  Object.assign(globalThis, { location: new URL(`${dashboardOrigin}/`) });
  control.replaceControlSocket();
  await waitUntil(() => sentBoardCreates.length === 2);
  assert.equal(await boardCreate, control.ANSWER_UNKNOWN_TEXT, 'server restart');
});
