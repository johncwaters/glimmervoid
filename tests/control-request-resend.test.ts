import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextEventLoopTurn, setTimeout as delay } from 'node:timers/promises';
import NodeWebSocket from 'ws';

import { NOT_CONNECTED_TEXT } from '../public/updates-view-core.ts';
import { createBackend } from '../server/backend/backend.ts';
import { currentSeq } from '../public/state/seq.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';

const SESSION_ID = 'resend-test-session';

function waitUntil(isDone: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (!isDone()) return;
      clearInterval(poll);
      resolve();
    }, 10);
  });
}

test('a dashboard request whose control socket is replaced before the answer arrives resolves with the server answer', async (testContext) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-resend-'));
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projects: [{ id: SESSION_ID, name: 'resend probe', path: tmpDir }], teams: [], repoRoots: [] }), 'utf8');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  const dashboardOrigin = `http://127.0.0.1:${boundPort(server)}`;
  const realFetch = globalThis.fetch;
  const sentFrames: string[] = [];
  const sentTypeCount = (type: string) => sentFrames.filter((frame) => JSON.parse(frame).type === type).length;
  const browserGlobals = {
    location: new URL(`${dashboardOrigin}/`),
    fetch: (input: string, init?: RequestInit) => realFetch(new URL(input, dashboardOrigin), { ...init, headers: { origin: dashboardOrigin } }),
    WebSocket: class extends NodeWebSocket {
      constructor(url: string) {
        super(url, { origin: dashboardOrigin });
        this.on('error', () => {});
      }

      override send(frame: string): void {
        sentFrames.push(frame);
        super.send(frame);
      }
    },
  };
  const previousGlobals = { location: Reflect.get(globalThis, 'location'), fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  Object.assign(globalThis, browserGlobals);
  const control = await import('../public/control-ws.ts');
  testContext.after(async () => {
    control.abandonControlSocket();
    Object.assign(globalThis, previousGlobals);
    await settleBackendShutdown(backend);
    server.closeAllConnections();
    await closeServer(server);
    if (previousConfigPath == null) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath != null) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let openedCountHeardByEarlierListener = 0;
  control.onControlSocketChange((change) => {
    if (change === 'opened') openedCountHeardByEarlierListener += 1;
  });
  let openedSocketCount = 0;
  control.onControlSocketChange((change) => {
    if (change === 'opened') openedSocketCount += 1;
  });
  control.connectControl();
  await waitUntil(() => openedSocketCount === 1);

  const answer = control.sendControlRequest('rename-session', { id: SESSION_ID, newName: 'hello' }, { timeoutMs: 10000 });
  const settledAnswer = answer.then((reply) => reply, (error: Error) => error);
  control.replaceControlSocket();
  await waitUntil(() => openedSocketCount === 2);
  assert.equal(openedCountHeardByEarlierListener, 2, 'a listener registered later replaced the earlier one');

  const reply = await settledAnswer;
  assert.ok(!(reply instanceof Error), `the request rejected: ${reply instanceof Error ? reply.message : ''}`);
  assert.equal(reply.type, 'session-action-result');
  assert.equal(reply.id, SESSION_ID);

  await testContext.test('a request with no carry window is sent on an open control socket, and neither held for a closed control socket nor resent after a close', async () => {
    const decidePlan = () => control.sendControlRequest('plan-decision', { id: SESSION_ID, planId: randomUUID(), decision: 'approve' }, { timeoutMs: 3000, carryWindowMs: 0 })
      .then(() => 'answered', (error: Error) => error.message);
    assert.equal(await decidePlan(), 'answered');
    control.abandonControlSocket();
    const decisionWhileClosed = decidePlan();
    const carriedMessage = control.sendControlRequest('rename-session', { id: SESSION_ID, newName: 'hello again' }, { timeoutMs: 10000 });
    const outcomeBeforeOpen = await Promise.race([decisionWhileClosed, delay(1000, 'held')]);
    control.connectControl();
    await waitUntil(() => openedSocketCount === 3);
    assert.equal((await carriedMessage).type, 'session-action-result');
    assert.equal(outcomeBeforeOpen, NOT_CONNECTED_TEXT);
    assert.equal(sentTypeCount('plan-decision'), 1);

    const decisionBeforeClose = decidePlan();
    control.replaceControlSocket();
    await waitUntil(() => openedSocketCount === 4);
    assert.equal(await decisionBeforeClose, control.ANSWER_UNKNOWN_TEXT);
    assert.equal(sentTypeCount('plan-decision'), 2);
  });

  await testContext.test('a stamped frame that answers a request moves the dashboard sequence the next applied reply is measured against', async () => {
    const answer = await control.sendControlRequest('get-agent-accounts', {}, { timeoutMs: 3000 });
    assert.equal(answer.type, 'agent-accounts');
    assert.equal(typeof answer.seq, 'number');
    assert.equal(currentSeq(), answer.seq);
  });

  await testContext.test('a request already sent when its socket drops for good is reported as maybe applied, never as unsent', async () => {
    const renameCountBefore = sentTypeCount('rename-session');
    const strandedMessage = control.sendControlRequest('rename-session', { id: SESSION_ID, newName: 'stranded' }, { timeoutMs: 300 })
      .then(() => 'answered', (error: Error) => error.message);
    assert.equal(sentTypeCount('rename-session'), renameCountBefore + 1);
    control.abandonControlSocket();
    const failureCause = await strandedMessage;
    assert.equal(failureCause, control.ANSWER_UNKNOWN_TEXT);
    assert.equal(control.didServerMaybeRun(failureCause), true);
  });

  await testContext.test('a frame sent while a missed heartbeat races the live socket is written once, after the race settles, to the socket that won', async () => {
    const raceFrameCount = (text: string) => sentFrames.filter((frame) => JSON.parse(frame).text === text).length;
    control.connectControl();
    await waitUntil(() => openedSocketCount === 5);

    control.raceLiveControlSocket();
    assert.equal(control.sendControlMsg({ type: 'client-log', scope: 'race-test', text: 'sent before the fresh socket won' }), true);
    assert.equal(raceFrameCount('sent before the fresh socket won'), 0, 'nothing is written into the challenged socket');
    await waitUntil(() => openedSocketCount === 6);
    assert.equal(raceFrameCount('sent before the fresh socket won'), 1);

    control.raceLiveControlSocket();
    assert.equal(control.sendControlMsg({ type: 'client-log', scope: 'race-test', text: 'sent before the live socket answered' }), true);
    assert.equal(raceFrameCount('sent before the live socket answered'), 0);
    control.dropLiveControlRace();
    assert.equal(raceFrameCount('sent before the live socket answered'), 1);
  });
});

test('a page token fetch that fails at once is retried after a delay, because a removed frame fails it at once forever', async (testContext) => {
  const FETCH_COUNT_THAT_PROVES_A_LOOP = 50;
  const previousGlobals = { location: Reflect.get(globalThis, 'location'), fetch: globalThis.fetch };
  let fetchCount = 0;
  Object.assign(globalThis, {
    location: new URL('http://127.0.0.1/'),
    fetch: () => {
      fetchCount += 1;
      return fetchCount < FETCH_COUNT_THAT_PROVES_A_LOOP ? Promise.reject(new TypeError('Failed to fetch')) : new Promise(() => {});
    },
  });
  const control = await import('../public/control-ws.ts');
  const { clearPageToken } = await import('../public/ws-token.ts');
  testContext.after(() => {
    control.abandonControlSocket();
    Object.assign(globalThis, previousGlobals);
  });

  clearPageToken();
  control.connectControl();
  await nextEventLoopTurn();

  assert.equal(fetchCount, 1);
});
