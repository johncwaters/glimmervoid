import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import NodeWebSocket from 'ws';

import { cloneOverlayTextFor } from '../public/session-card/clone-progress-core.ts';
import { createBackend } from '../server/backend/backend.ts';
import type { RepositoryCloneJob } from '../shared/contracts/control/settings-messages.ts';
import { STATES } from '../shared/states.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';

const SLOW_FAKE_GIT = `#!/bin/sh
case "$*" in *" clone "*) ;; *) exit 1 ;; esac
target=""; for a in "$@"; do target="$a"; done
trap 'exit 143' TERM
printf 'Receiving objects:  50%% (5/10)\\r' >&2
sleep 0.4
case "$target" in *broken*) echo "fatal: repository not found" >&2; exit 128;; esac
mkdir -p "$target/.git"; exit 0
`;

type Frame = Record<string, unknown>;

function nextMatchingFrame(socket: NodeWebSocket, matches: (frame: Frame) => boolean): Promise<Frame> {
  return new Promise((resolve) => {
    const onMessage = (raw: Buffer) => {
      const frame = JSON.parse(raw.toString('utf8')) as Frame;
      if (!matches(frame)) return;
      socket.off('message', onMessage);
      resolve(frame);
    };
    socket.on('message', onMessage);
  });
}

async function openControlSocket(origin: string): Promise<NodeWebSocket> {
  const tokenResponse = await fetch(`${origin}/control-token`, { headers: { origin } });
  const body = (await tokenResponse.json()) as { token: string };
  const socket = new NodeWebSocket(`${origin.replace('http:', 'ws:')}/control?token=${encodeURIComponent(body.token)}`, { origin });
  await once(socket, 'open');
  return socket;
}

function sendAddClone(socket: NodeWebSocket, requestId: string, name: string, cloneUrl: string): Promise<Frame> {
  const replyPromise = nextMatchingFrame(socket, (frame) => frame.type === 'add-session-result' && frame.requestId === requestId);
  socket.send(JSON.stringify({ type: 'add-session', requestId, name, path: '', cloneUrl, agent: 'shell' }));
  return replyPromise;
}

test('add-session with cloneUrl replies immediately over the real backend, shares one clone job, and marks FAILED on clone error', async (testContext) => {
  if (process.platform === 'win32') return;
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-clone-session-')));
  const cloneRoot = path.join(scratch, 'repos');
  const binDir = path.join(scratch, 'bin');
  const configPath = path.join(scratch, 'config.json');
  fs.mkdirSync(cloneRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'git'), SLOW_FAKE_GIT, { mode: 0o755 });
  fs.writeFileSync(configPath, JSON.stringify({ repoRoots: [cloneRoot], projects: [] }), 'utf8');

  const pathBefore = process.env.PATH;
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.PATH = `${binDir}${path.delimiter}${pathBefore}`;
  process.env.GLIMMERVOID_CONFIG = configPath;

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  const origin = `http://127.0.0.1:${boundPort(server)}`;
  const socket = await openControlSocket(origin);

  testContext.after(async () => {
    socket.close();
    await settleBackendShutdown(backend);
    server.closeAllConnections();
    await closeServer(server);
    process.env.PATH = pathBefore;
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const cloningFramePromise = nextMatchingFrame(
    socket,
    (frame) => frame.type === 'repository-clones'
      && Array.isArray(frame.jobs)
      && frame.jobs.some((job: Frame) => job.name === 'acme/standing-orders' && job.state === 'cloning' && typeof job.path === 'string'),
  );
  const doneFramePromise = nextMatchingFrame(
    socket,
    (frame) => frame.type === 'repository-clones'
      && Array.isArray(frame.jobs)
      && frame.jobs.some((job: Frame) => job.name === 'acme/standing-orders' && job.state === 'done'),
  );

  const [firstReply, secondReply] = await Promise.all([
    sendAddClone(socket, 'req-1', 'standing-orders', 'https://github.com/acme/standing-orders'),
    sendAddClone(socket, 'req-2', 'standing-orders-2', 'https://github.com/acme/standing-orders.git'),
  ]);
  assert.equal(firstReply.ok, true);
  assert.equal(secondReply.ok, true);
  assert.equal(fs.existsSync(path.join(cloneRoot, 'standing-orders', '.git')), false);

  const cloningFrame = await cloningFramePromise;
  const cloningJobs = cloningFrame.jobs as RepositoryCloneJob[];
  assert.match(cloneOverlayTextFor(STATES.INITIALIZING, path.join(cloneRoot, 'standing-orders'), cloningJobs) ?? '', /^Cloning acme\/standing-orders:/);

  const doneFrame = await doneFramePromise;
  assert.equal(cloneOverlayTextFor(STATES.INITIALIZING, path.join(cloneRoot, 'standing-orders'), doneFrame.jobs as RepositoryCloneJob[]), null);
  assert.equal(fs.existsSync(path.join(cloneRoot, 'standing-orders', '.git')), true);

  const failedStatusPromise = nextMatchingFrame(
    socket,
    (frame) => frame.type === 'session-status'
      && typeof frame.transition === 'object'
      && frame.transition !== null
      && Reflect.get(frame.transition, 'to') === 'FAILED',
  );
  const brokenReply = await sendAddClone(socket, 'req-3', 'broken', 'https://github.com/acme/broken');
  assert.equal(brokenReply.ok, true);
  const failedStatus = await failedStatusPromise;
  assert.equal(failedStatus.id, brokenReply.sessionId);
  const failureReason = typeof failedStatus.failureReason === 'string' ? failedStatus.failureReason : '';
  assert.match(failureReason, /repository not found/);
});
