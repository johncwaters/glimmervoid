import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import headless from '@xterm/headless';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';

import { createBackend } from '../server/backend/backend.ts';
import { isSameMachineViewer } from '../server/core/upgrade-route.ts';
import { PtySizeFrame } from '../shared/contracts/data-messages.ts';
import { SCREEN_KEEPER_ATTACH_SCROLLBACK, SCREEN_KEEPER_SCROLLBACK, SCREEN_RESET } from '../session/core/screen-keeper-core.ts';
import type { Session } from '../session/sessions.ts';
import {
  binaryFramesOf, closeSocket, dashboardClient, openDataRecordingSocket, openRecordingSocket, textFramesOf, waitForMessage,
} from './helpers/dashboard-ws.ts';
import type { DashboardClient, DataRecordingSocket } from './helpers/dashboard-ws.ts';
import { capturingPty, fakePty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { waitFor } from './helpers/wait-for.ts';

const STREAM_DEADLINE_MS = 10_000;

const { Terminal } = headless;

const SESSION_ID = 'a0000000-0000-4000-8000-000000000003';

type Cell = [string, number, number, number, boolean, boolean];

type Viewer = DataRecordingSocket;

interface ControlFrame {
  type: string;
  message?: string;
}

interface AttachContext {
  tmpDir: string;
  prevEnv: string | undefined;
  server: Server;
  backend: Backend;
  client: DashboardClient;
  session: Session;
}

const booted: { context: AttachContext | null } = { context: null };

function ctx(): AttachContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function attachFakePty(): void {
  ctx().session.ptyProcess = fakePty();
  ctx().session._ptyAlive = true;
}

function openViewer(): Promise<Viewer> {
  return openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}`);
}

function newTerminal(cols: number, rows: number): HeadlessTerminal {
  return new Terminal({ cols, rows, scrollback: SCREEN_KEEPER_SCROLLBACK, allowProposedApi: true });
}

function write(terminal: HeadlessTerminal, data: string): Promise<void> {
  return new Promise((resolve) => { terminal.write(data, () => resolve()); });
}

function dump(terminal: HeadlessTerminal): Cell[][] {
  const buffer = terminal.buffer.active;
  const rows: Cell[][] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    const cells: Cell[] = [];
    if (line) {
      for (let x = 0; x < terminal.cols; x += 1) {
        const cell = line.getCell(x);
        if (!cell) continue;
        cells.push([
          cell.getChars(),
          cell.getWidth(),
          cell.getFgColor(),
          cell.getBgColor(),
          cell.isBold() !== 0,
          cell.isInverse() !== 0,
        ]);
      }
    }
    rows.push(cells);
  }
  return rows;
}

function buildLine(index: number): string {
  const tint = 31 + (index % 7);
  const wide = index % 5 === 0 ? ' 世界' : '';
  return `\x1b[${tint}mbuild step ${index}\x1b[0m ${'.'.repeat(index % 40)}${wide}\r\n`;
}

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(() => resolve(), ms); });
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

async function waitForScreenParsed(session: Session): Promise<void> {
  await session.getDeepScreenSnapshot();
}

test.before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-dataws-attach-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  const projects = [{ id: SESSION_ID, name: 'attach-target', path: projectDir }];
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
  if (!booted.context) return;
  const { backend, server, session, prevEnv, tmpDir } = booted.context;
  session.ptyProcess = null;
  session._ptyAlive = false;
  session._output.disposeScreenKeeper();
  await settleBackendShutdown(backend);
  server.closeAllConnections();
  await closeServer(server);
  if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a socket attaching under continuous output ends up on the live screen, byte for byte', async () => {
  attachFakePty();
  const session = ctx().session;
  const emitted: string[] = [];

  const emit = (line: string): void => {
    emitted.push(line);
    session._handlePtyData(line);
  };

  for (let index = 0; index < 120; index += 1) emit(buildLine(index));
  await waitForScreenParsed(session);

  const viewer = await openViewer();

  for (let index = 120; index < 200; index += 1) {
    emit(buildLine(index));
    if (index % 8 === 0) await yieldTurn();
  }
  await waitFor(
    () => binaryFramesOf(viewer).length >= 1 && textFramesOf(viewer).join('').includes('build step 199'),
    'viewer received attach snapshot and live tail through step 199',
    STREAM_DEADLINE_MS,
  );

  assert.equal(binaryFramesOf(viewer).length, 1, 'exactly one size frame on attach and no change after it');
  const size = PtySizeFrame.parse(JSON.parse(binaryFramesOf(viewer)[0] ?? ''));

  const snapshotFrame = textFramesOf(viewer)[0];
  assert.ok(snapshotFrame, 'the socket got a screen frame');
  assert.ok(snapshotFrame.startsWith(SCREEN_RESET), 'the screen frame opens with the shared reset prefix');

  const liveTail = textFramesOf(viewer).slice(1).join('');
  const fullStream = emitted.join('');
  assert.ok(
    fullStream.endsWith(liveTail),
    'everything after the snapshot is the exact suffix of the stream: no byte arrived twice and none went missing',
  );

  const reference = newTerminal(size.cols, size.rows);
  await write(reference, fullStream);

  const replay = newTerminal(size.cols, size.rows);
  await write(replay, textFramesOf(viewer).join(''));

  assert.deepEqual(dump(replay), dump(reference), 'what the socket received IS the live screen');
  assert.equal(replay.buffer.active.cursorX, reference.buffer.active.cursorX);
  assert.equal(replay.buffer.active.cursorY, reference.buffer.active.cursorY);

  await closeSocket(viewer.ws);
  reference.dispose();
  replay.dispose();
});

test('a same-machine viewer attaches without compression, while forwarded, LAN and remote-listener viewers keep it', async () => {
  attachFakePty();
  const viewer = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}?history=screen`);
  assert.equal(viewer.ws.extensions, '', 'a loopback viewer negotiated no extension');
  await closeSocket(viewer.ws);

  assert.equal(isSameMachineViewer({ trust: 'local', peerAddress: '127.0.0.1', hostHeader: 'box.example.com' }), false, 'forwarded with a public Host');
  assert.equal(isSameMachineViewer({ trust: 'local', peerAddress: '192.168.1.20', hostHeader: '127.0.0.1:3000' }), false, 'a LAN peer');
  assert.equal(isSameMachineViewer({ trust: 'remote', peerAddress: '::ffff:127.0.0.1', hostHeader: 'localhost:3000' }), false, 'the remote listener');
  assert.equal(isSameMachineViewer({ trust: 'local', peerAddress: '127.0.0.1', hostHeader: undefined }), false, 'no Host header');
});

test('a second socket attaching to the same session lands on the same screen', async () => {
  attachFakePty();
  const session = ctx().session;
  const first = await openViewer();
  const emitted: string[] = [];
  for (let index = 200; index < 260; index += 1) {
    const line = buildLine(index);
    emitted.push(line);
    session._handlePtyData(line);
  }
  await waitFor(
    () => textFramesOf(first).join('').includes('build step 259'),
    'first viewer received output through step 259',
    STREAM_DEADLINE_MS,
  );
  await waitForScreenParsed(session);

  const second = await openViewer();
  await waitFor(
    () => textFramesOf(second).join('').includes('build step 259'),
    'second viewer received snapshot through step 259',
    STREAM_DEADLINE_MS,
  );

  const firstReplay = newTerminal(80, 24);
  await write(firstReplay, textFramesOf(first).join(''));
  const secondReplay = newTerminal(80, 24);
  await write(secondReplay, textFramesOf(second).join(''));

  assert.deepEqual(dump(secondReplay), dump(firstReplay), 'a late socket sees what the early one sees');

  await closeSocket(first.ws);
  await closeSocket(second.ws);
  firstReplay.dispose();
  secondReplay.dispose();
});

test('a hidden card attaching paused gets no screen until it resumes, then lands on the live screen without reconnecting, and pausing again stops live bytes', async () => {
  attachFakePty();
  const session = ctx().session;
  for (let index = 300; index < 340; index += 1) session._handlePtyData(buildLine(index));
  await waitForScreenParsed(session);

  const hidden = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}?output=paused`);
  let live: Awaited<ReturnType<typeof openViewer>> | null = null;
  try {
    for (let index = 340; index < 360; index += 1) session._handlePtyData(buildLine(index));
    await waitFor(
      () => binaryFramesOf(hidden).some((frame) => frame.includes('output-beat')),
      'paused viewer received output-beat frame',
      STREAM_DEADLINE_MS,
    );

    assert.deepEqual(textFramesOf(hidden), [], 'no replay or live bytes reach a paused card');
    const beatFrames = binaryFramesOf(hidden).filter((frame) => frame.includes('output-beat'));
    assert.ok(beatFrames.length >= 1, 'output while paused still reaches the card as an activity beat');

    hidden.ws.send(JSON.stringify({ type: 'resume-output' }));
    await waitFor(
      () => (textFramesOf(hidden)[0] ?? '').startsWith(SCREEN_RESET),
      'resumed viewer received reset screen frame',
      STREAM_DEADLINE_MS,
    );
    for (let index = 360; index < 380; index += 1) session._handlePtyData(buildLine(index));
    await waitFor(
      () => textFramesOf(hidden).join('').includes('build step 379'),
      'resumed viewer received output through step 379',
      STREAM_DEADLINE_MS,
    );
    await waitForScreenParsed(session);
    live = await openViewer();
    await waitFor(
      () => textFramesOf(live as Viewer).join('').includes('build step 379'),
      'live viewer received snapshot through step 379',
      STREAM_DEADLINE_MS,
    );

    assert.ok((textFramesOf(hidden)[0] ?? '').startsWith(SCREEN_RESET), 'resume opens with the shared reset prefix and the current screen');
    const hiddenReplay = newTerminal(80, 24);
    await write(hiddenReplay, textFramesOf(hidden).join(''));
    const liveReplay = newTerminal(80, 24);
    await write(liveReplay, textFramesOf(live).join(''));
    assert.deepEqual(dump(hiddenReplay), dump(liveReplay), 'the resumed socket sees what a live socket sees');

    const textFrameCountBeforePause = textFramesOf(hidden).length;
    hidden.ws.send(JSON.stringify({ type: 'pause-output' }));
    await settle(150);
    for (let index = 380; index < 400; index += 1) session._handlePtyData(buildLine(index));
    await waitFor(
      () => textFramesOf(live as Viewer).join('').includes('build step 399'),
      'live viewer received output through step 399 while hidden viewer is paused',
      STREAM_DEADLINE_MS,
    );
    await settle(150);
    assert.equal(textFramesOf(hidden).length, textFrameCountBeforePause, 'a card that pauses again mid-stream gets no live bytes');

    hiddenReplay.dispose();
    liveReplay.dispose();
  } finally {
    await closeSocket(hidden.ws);
    if (live) await closeSocket(live.ws);
  }
});

test('a deep attach carries history past the attach depth, loses no live byte and keeps input sent while it serializes', async () => {
  const session = ctx().session;
  const ptyWrites: string[] = [];
  session.ptyProcess = capturingPty(ptyWrites);
  session._ptyAlive = true;
  const emitted: string[] = [];
  const emit = (line: string): void => {
    emitted.push(line);
    session._handlePtyData(line);
  };

  const historyLineCount = SCREEN_KEEPER_ATTACH_SCROLLBACK * 3;
  for (let index = 0; index < historyLineCount; index += 1) emit(buildLine(index));
  await waitForScreenParsed(session);

  const viewer = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}?history=deep`);
  viewer.ws.send(JSON.stringify({ type: 'input', data: 'typed during the deep serialize' }));
  for (let index = historyLineCount; index < historyLineCount + 80; index += 1) {
    emit(buildLine(index));
    if (index % 8 === 0) await yieldTurn();
  }
  await waitFor(
    () => ptyWrites.length >= 1 && binaryFramesOf(viewer).length >= 1 && textFramesOf(viewer).join('').includes(`build step ${historyLineCount + 79}`),
    'deep attach delivered input, size frame, and live tail',
    STREAM_DEADLINE_MS,
  );

  assert.deepEqual(ptyWrites, ['typed during the deep serialize'], 'input sent before the socket was wired still reaches the PTY');

  const size = PtySizeFrame.parse(JSON.parse(binaryFramesOf(viewer)[0] ?? ''));
  const snapshotFrame = textFramesOf(viewer)[0];
  assert.ok(snapshotFrame?.startsWith(SCREEN_RESET), 'the deep snapshot opens with the shared reset prefix');
  assert.ok(emitted.join('').endsWith(textFramesOf(viewer).slice(1).join('')), 'no live byte arrived twice and none went missing');

  const reference = newTerminal(size.cols, size.rows);
  await write(reference, emitted.join(''));
  const replay = newTerminal(size.cols, size.rows);
  await write(replay, textFramesOf(viewer).join(''));

  const referenceRows = dump(reference);
  assert.ok(replay.buffer.active.length > SCREEN_KEEPER_ATTACH_SCROLLBACK + size.rows, 'the replay reaches past the attach depth');
  assert.deepEqual(dump(replay).slice(-referenceRows.length), referenceRows, 'every line of this history arrived, cell for cell');

  await closeSocket(viewer.ws);
  reference.dispose();
  replay.dispose();
});

test('a deep attach made while hidden still carries its deep history once the card is revealed', async () => {
  attachFakePty();
  const session = ctx().session;
  const historyLineCount = SCREEN_KEEPER_ATTACH_SCROLLBACK * 3;
  for (let index = 0; index < historyLineCount; index += 1) session._handlePtyData(buildLine(index));
  await waitForScreenParsed(session);

  const hidden = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}?history=deep&output=paused`);
  await waitFor(
    () => binaryFramesOf(hidden).length >= 1,
    'paused deep attach delivered size frame',
    STREAM_DEADLINE_MS,
  );
  assert.deepEqual(textFramesOf(hidden), [], 'no history reaches the card while it is hidden');
  for (let index = historyLineCount; index < historyLineCount + 20; index += 1) session._handlePtyData(buildLine(index));
  await waitForScreenParsed(session);

  hidden.ws.send(JSON.stringify({ type: 'resume-output' }));
  await waitFor(
    () => textFramesOf(hidden).length >= 1,
    'resumed deep attach delivered coalesced screen frame',
    STREAM_DEADLINE_MS,
  );

  const resumedFrames = textFramesOf(hidden);
  assert.equal(resumedFrames.length, 1, 'resuming a held deep attach coalesces snapshot and missed bytes into one frame');
  assert.ok((resumedFrames[0] ?? '').startsWith(SCREEN_RESET), 'the coalesced resume frame opens with the shared reset prefix');

  const size = PtySizeFrame.parse(JSON.parse(binaryFramesOf(hidden)[0] ?? ''));
  const replay = newTerminal(size.cols, size.rows);
  await write(replay, resumedFrames.join(''));
  assert.ok(replay.buffer.active.length > SCREEN_KEEPER_ATTACH_SCROLLBACK + size.rows, 'the revealed card reaches past the attach depth');
  const live = await openViewer();
  await waitFor(
    () => textFramesOf(live).join('').includes(`build step ${historyLineCount + 19}`),
    'live viewer received snapshot through latest hidden step',
    STREAM_DEADLINE_MS,
  );
  const liveReplay = newTerminal(size.cols, size.rows);
  await write(liveReplay, textFramesOf(live).join(''));
  assert.deepEqual(dump(replay).slice(-size.rows), dump(liveReplay).slice(-size.rows), 'and it ends on the live screen, output while hidden included');

  await closeSocket(hidden.ws);
  await closeSocket(live.ws);
  replay.dispose();
  liveReplay.dispose();
});

test('an oversized frame sent while a deep attach serializes closes that socket and reports it without crashing the server', async () => {
  attachFakePty();
  const session = ctx().session;
  const realDeepSnapshot = session.getDeepScreenSnapshot;
  let releaseDeepSnapshot = (): void => {};
  const deepSnapshotReleased = new Promise<void>((resolve) => { releaseDeepSnapshot = resolve; });
  session.getDeepScreenSnapshot = async () => {
    await deepSnapshotReleased;
    return realDeepSnapshot.call(session);
  };
  const control = await openRecordingSocket<ControlFrame>(ctx().client);
  const viewer = await openDataRecordingSocket(ctx().client, `/terminals/${SESSION_ID}?history=deep`);
  const viewerErrors: Error[] = [];
  viewer.ws.on('error', (error) => viewerErrors.push(error));
  const viewerCloseCode = new Promise<number>((resolve) => { viewer.ws.once('close', (code) => resolve(code)); });

  viewer.ws.send('x'.repeat(2 * 1024 * 1024 + 1));

  assert.equal(await viewerCloseCode, 1009, 'the server closes the socket as message too big');
  const report = await waitForMessage(
    control.received,
    (frame) => frame.type === 'session-error',
    'the oversized frame session-error',
  );
  assert.equal(report.message, 'Message too large - try pasting smaller chunks');

  releaseDeepSnapshot();
  session.getDeepScreenSnapshot = realDeepSnapshot;
  await settle(50);
  assert.equal(control.received.filter((frame) => frame.type === 'session-error').length, 1, 'the error is reported once');
  await closeSocket(control.ws);
});
