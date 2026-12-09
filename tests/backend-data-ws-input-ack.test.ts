import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import { createWsSender } from '../server/ws-sender.ts';
import { InputAckFrame } from '../shared/contracts/data-messages.ts';
import { decideInputBufferMode, inputBufferViewModelOf } from '../public/session-card/input-buffer-core.ts';
import {
  acknowledgeTerminalInput,
  createTerminalInputQueue,
  enqueueTerminalInput,
  renderHeldInputPreview,
  resetInFlightEntries,
  takeUnsentEntries,
} from '../public/session-card/terminal-input-core.ts';
import type { Session } from '../session/sessions.ts';
import { binaryFramesOf, closeSocket, dashboardClient, openDataRecordingSocket } from './helpers/dashboard-ws.ts';
import type { DashboardClient, DataRecordingSocket } from './helpers/dashboard-ws.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { waitFor } from './helpers/wait-for.ts';

const SESSION_ID = 'a0000000-0000-4000-8000-000000000041';

interface InputAckContext {
  tmpDir: string;
  prevEnv: string | undefined;
  server: Server;
  backend: Backend;
  client: DashboardClient;
  session: Session;
}

const booted: { context: InputAckContext | null } = { context: null };

function ctx(): InputAckContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function inputAckSeqsOf(viewer: DataRecordingSocket): number[] {
  const seqs: number[] = [];
  for (const raw of binaryFramesOf(viewer)) {
    const parsed = InputAckFrame.safeParse(JSON.parse(raw));
    if (parsed.success) seqs.push(parsed.data.seq);
  }
  return seqs;
}

test.before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-dataws-ack-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  const projects = [{ id: SESSION_ID, name: 'ack-target', path: projectDir }];
  fs.writeFileSync(cfgPath, JSON.stringify({ projects, teams: [], repoRoots: [] }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = cfgPath;

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  const client = await dashboardClient(boundPort(server));

  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the configured project is a session in the backend map');
  booted.context = { tmpDir, prevEnv, server, backend, client, session };
});

test.after(async () => {
  const active = booted.context;
  booted.context = null;
  if (!active) return;
  active.session.ptyProcess = null;
  active.session._ptyAlive = false;
  active.session._output.disposeScreenKeeper();
  await settleBackendShutdown(active.backend);
  active.server.closeAllConnections();
  await closeServer(active.server);
  if (active.prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (active.prevEnv != null) process.env.GLIMMERVOID_CONFIG = active.prevEnv;
  fs.rmSync(active.tmpDir, { recursive: true, force: true });
});

test('sequenced terminal input is acknowledged and deduplicated across reconnects', async () => {
  const writes: string[] = [];
  ctx().session.ptyProcess = capturingPty(writes);
  ctx().session._ptyAlive = true;

  const queue = createTerminalInputQueue('tab-client-1');
  enqueueTerminalInput(queue, 'echo hi', 1024);
  enqueueTerminalInput(queue, '\r', 1024);

  const firstSocket = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}`);
  const firstBatch = takeUnsentEntries(queue, 1);
  assert.equal(firstBatch.length, 2);
  firstSocket.ws.send(JSON.stringify({ type: 'input', data: firstBatch[0].bytes, clientId: queue.clientId, seq: firstBatch[0].seq }));
  await waitFor(() => inputAckSeqsOf(firstSocket).includes(1), 'first input ack');
  assert.deepEqual(writes, ['echo hi']);

  await closeSocket(firstSocket.ws);
  resetInFlightEntries(queue);

  const secondSocket = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}`);
  const replayBatch = takeUnsentEntries(queue, 2);
  assert.equal(replayBatch.length, 2);
  for (const entry of replayBatch) {
    secondSocket.ws.send(JSON.stringify({ type: 'input', data: entry.bytes, clientId: queue.clientId, seq: entry.seq }));
  }
  await waitFor(() => inputAckSeqsOf(secondSocket).includes(2), 'second input ack');

  assert.deepEqual(writes, ['echo hi', '\r']);
  assert.equal(acknowledgeTerminalInput(queue, 2), 2);
  assert.equal(queue.entries.length, 0);

  await closeSocket(secondSocket.ws);
});

test('held input preview applies backspaces, word deletes, and newlines cleanly', () => {
  const preview = renderHeldInputPreview([
    { bytes: 'helloo\x7f' },
    { bytes: ' world\x1b\x7fmobile\rnext line' },
  ]);
  assert.equal(preview, 'hello mobile\nnext line');
});

test('input buffer bar distinguishes holding while offline from post-reload recovery', () => {
  const holdingMode = decideInputBufferMode({ hasPendingEntries: true, isHoldingVisible: true, recoveredText: '' });
  assert.equal(holdingMode, 'holding');
  const holdingView = inputBufferViewModelOf({ mode: holdingMode, previewText: 'typed offline' });
  assert.equal(holdingView.isVisible, true);
  assert.equal(holdingView.canSend, false);

  const recoveredMode = decideInputBufferMode({ hasPendingEntries: false, isHoldingVisible: false, recoveredText: 'before reload' });
  assert.equal(recoveredMode, 'recovered');
  const recoveredView = inputBufferViewModelOf({ mode: recoveredMode, previewText: 'before reload' });
  assert.equal(recoveredView.isVisible, true);
  assert.equal(recoveredView.canSend, true);

  const hiddenMode = decideInputBufferMode({ hasPendingEntries: false, isHoldingVisible: false, recoveredText: '' });
  assert.equal(hiddenMode, 'hidden');
  assert.equal(inputBufferViewModelOf({ mode: hiddenMode, previewText: '' }).isVisible, false);
});

test('ws-sender preserves both pty-size and input-ack out-of-band frames under backpressure', async () => {
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 2_000_000,
    send(payload: string | Uint8Array) {
      sent.push(typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8'));
    },
    close() {},
  };
  const sender = createWsSender(socket, { highWaterMark: 1024, lowWaterMark: 512, stallCloseMs: 60_000 });
  sender.sendOutOfBand(Buffer.from(JSON.stringify({ type: 'pty-size', cols: 100, rows: 30, seq: 2 })), 'pty-size');
  sender.sendOutOfBand(Buffer.from(JSON.stringify({ type: 'input-ack', seq: 1 })), 'input-ack');
  socket.bufferedAmount = 0;
  sender.onData('x');
  await new Promise((resolve) => { setImmediate(resolve); });
  sender.destroy();
  assert.ok(sent.includes(JSON.stringify({ type: 'pty-size', cols: 100, rows: 30, seq: 2 })));
  assert.ok(sent.includes(JSON.stringify({ type: 'input-ack', seq: 1 })));
});
