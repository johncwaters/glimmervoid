import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import zlib from 'node:zlib';

import { createBackend } from '../server/backend/backend.ts';
import { MAX_UPLOAD_BYTES } from '../server/core/upload-core.ts';
import { imageFileNameOf } from '../server/trace/core/trace-image-core.ts';
import type { Session } from '../session/sessions.ts';
import { dashboardClient, openSocket } from './helpers/dashboard-ws.ts';
import type { DashboardClient } from './helpers/dashboard-ws.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';

const SESSION_ID = 'a0000000-0000-4000-8000-000000000001';

interface UploadRouteContext {
  tmpDir: string;
  clientDir: string;
  prevEnv: string | undefined;
  server: Server;
  backend: Backend;
  base: string;
  session: Session;
}

const booted: { context: UploadRouteContext | null } = { context: null };

const HASHED_ASSET = 'index-Ab12Cd34.js';

function writeWithBrotliSibling(filePath: string, text: string): void {
  fs.writeFileSync(filePath, text);
  fs.writeFileSync(`${filePath}.br`, zlib.brotliCompressSync(Buffer.from(text)));
}

const ptyWrites: string[] = [];

function ctx(): UploadRouteContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function attachFakePty(): void {
  ptyWrites.length = 0;
  ctx().session.ptyProcess = capturingPty(ptyWrites);
  ctx().session._ptyAlive = true;
}

function detachFakePty(): void {
  ctx().session.ptyProcess = null;
  ctx().session._ptyAlive = false;
}

function uploadsDirFor(id: string): string {
  return path.join(glimmervoidStatePath('uploads'), id);
}

function listUploads(id: string): string[] {
  try {
    return fs.readdirSync(uploadsDirFor(id));
  } catch {
    return [];
  }
}

async function waitForUploadCount(id: string, expected: number): Promise<number> {
  const deadline = Date.now() + 3000;
  while (listUploads(id).length !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return listUploads(id).length;
}

async function fetchAfterReset(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    return fetch(url, init);
  }
}

test.before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-uploadroute-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  const projects = [{ id: SESSION_ID, name: 'upload-target', path: projectDir }];
  fs.writeFileSync(cfgPath, JSON.stringify({ projects, teams: [], repoRoots: [] }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = cfgPath;

  const clientDir = path.join(tmpDir, 'client');
  fs.mkdirSync(path.join(clientDir, 'assets'), { recursive: true });
  writeWithBrotliSibling(path.join(clientDir, 'index.html'), `<!doctype html>${'<p>shell</p>'.repeat(200)}`);
  writeWithBrotliSibling(path.join(clientDir, 'assets', HASHED_ASSET), `export const shell = '${'x'.repeat(4000)}';`);

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: clientDir });

  server.on('request', backend.app);
  await listenOnLoopback(server);

  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the configured project is a session in the backend map');
  assert.equal(session.pid, null, 'the session is dormant; no PTY was spawned by this test');

  booted.context = { tmpDir, clientDir, prevEnv, server, backend, base: `http://127.0.0.1:${boundPort(server)}`, session };
});

test.after(async () => {
  if (!booted.context) return;
  const { backend, server, prevEnv, tmpDir } = booted.context;
  detachFakePty();
  await settleBackendShutdown(backend);

  server.closeAllConnections();
  await closeServer(server);
  if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('unknown session id is rejected 404', async () => {
  const res = await fetch(`${ctx().base}/upload/no-such-session`, {
    method: 'POST', body: 'x', headers: { 'content-type': 'image/png' },
  });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'unknown session' });
});

test('a non-image content type with no upload name header is rejected 415 and writes nothing', async () => {
  attachFakePty();
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST', body: 'not an image', headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(res.status, 415);
  const body = await res.json();
  assert.equal(typeof body.error, 'string');
  assert.deepEqual(listUploads(SESSION_ID), [], 'nothing reached the disk');
  assert.deepEqual(ptyWrites, [], 'nothing reached the terminal');
});

test('a missing content type and no upload name header is rejected 415', async () => {
  attachFakePty();
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, { method: 'POST', body: 'x' });
  assert.equal(res.status, 415, 'undici sends text/plain for a string body; either way it is not an image');
  assert.deepEqual(ptyWrites, []);
});

test('a named non-image upload is saved with the sanitized extension and bracket-pasted', async () => {
  attachFakePty();
  const bytes = Buffer.from('255044462d312e370a', 'hex');
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST',
    body: bytes,
    headers: { 'content-type': 'application/pdf', 'x-glimmervoid-upload-name': encodeURIComponent('report.pdf') },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);

  assert.equal(path.dirname(body.path), uploadsDirFor(SESSION_ID), 'saved beside the temp config, per session');
  assert.equal(path.extname(body.path), '.pdf');
  assert.equal(path.basename(body.path).includes('report'), false, 'the client name never reaches the filesystem');
  assert.deepEqual(fs.readFileSync(body.path), bytes, 'bytes land verbatim');

  assert.deepEqual(ptyWrites, [`\x1b[200~${body.path} \x1b[201~`], 'exactly the bracketed paste, nothing else');
  fs.rmSync(body.path, { force: true });
});

test('a named upload with no extension is saved with none', async () => {
  attachFakePty();
  const bytes = Buffer.from('all: build\n', 'utf8');
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST',
    body: bytes,
    headers: { 'content-type': 'application/octet-stream', 'x-glimmervoid-upload-name': encodeURIComponent('Makefile') },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(path.extname(body.path), '', 'no extension is a legal upload name');
  assert.equal(path.basename(body.path).includes('Makefile'), false, 'the client name never reaches the filesystem');
  assert.deepEqual(fs.readFileSync(body.path), bytes);
  assert.deepEqual(ptyWrites, [`\x1b[200~${body.path} \x1b[201~`]);
  fs.rmSync(body.path, { force: true });
});

test('an image is saved under the config dir and its path is bracket-pasted into the PTY', async () => {
  attachFakePty();
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST', body: bytes, headers: { 'content-type': 'image/png' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);

  assert.equal(path.dirname(body.path), uploadsDirFor(SESSION_ID), 'saved beside the temp config, per session');
  assert.equal(path.extname(body.path), '.png');
  assert.deepEqual(fs.readFileSync(body.path), bytes, 'bytes land verbatim');

  assert.deepEqual(ptyWrites, [`\x1b[200~${body.path} \x1b[201~`], 'exactly the bracketed paste, nothing else');
  assert.equal(ptyWrites[0].includes('\r'), false, 'the operator presses Enter, not Glimmervoid');
  assert.equal(ptyWrites[0].includes('\n'), false);

  const served = await fetch(`${ctx().base}/upload/${SESSION_ID}/${path.basename(body.path)}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), bytes, 'the session reads back the same bytes');

  const plantedName = path.basename(body.path).replace(/\.png$/, '.txt');
  fs.writeFileSync(path.join(uploadsDirFor(SESSION_ID), plantedName), 'not an image');
  assert.equal((await fetch(`${ctx().base}/upload/${SESSION_ID}/${plantedName}`)).status, 404, 'only images are served');
  assert.equal((await fetch(`${ctx().base}/upload/${SESSION_ID}/..%2Fconfig.json`)).status, 404, 'no path escapes the uploads folder');
  fs.rmSync(path.join(uploadsDirFor(SESSION_ID), plantedName));
});

function postChunkedUpload(sessionId: string, totalBytes: number): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: boundPort(ctx().server), method: 'POST', path: `/upload/${sessionId}`,
      headers: { 'content-type': 'image/png', 'transfer-encoding': 'chunked' },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    const chunk = Buffer.alloc(1024 * 1024, 0x41);
    let bytesSent = 0;
    const writeMore = () => {
      while (bytesSent < totalBytes) {
        bytesSent += chunk.length;
        if (!request.write(chunk)) {
          request.once('drain', writeMore);
          return;
        }
      }
      request.end();
    };
    writeMore();
  });
}

function postDeclaredUploadAndKeepSending(sessionId: string, declaredBytes: number, sendBytes: number = 4 * 1024 * 1024): Promise<{ statusLine: string; socketError: string | null }> {
  return new Promise((resolve) => {
    const socket = net.connect(boundPort(ctx().server), '127.0.0.1');
    const chunk = Buffer.alloc(1024 * 1024, 0x41);
    let responseText = '';
    let socketError: string | null = null;
    socket.on('error', (error: NodeJS.ErrnoException) => { socketError = error.code ?? error.message; });
    socket.on('close', () => resolve({ statusLine: responseText.split('\r\n')[0] ?? '', socketError }));
    socket.once('data', async (firstResponseBytes: Buffer) => {
      responseText = firstResponseBytes.toString('utf8');
      for (let bytesSent = 0; bytesSent < sendBytes && !socket.destroyed; bytesSent += chunk.length) {
        if (!socket.write(chunk)) await new Promise((resolveDrain) => socket.once('drain', resolveDrain));
        await new Promise((resolveTick) => setTimeout(resolveTick, 5));
      }
      socket.end();
    });
    socket.write(
      `POST /upload/${sessionId} HTTP/1.1\r\n`
      + 'Host: 127.0.0.1\r\n'
      + 'content-type: image/png\r\n'
      + `content-length: ${declaredBytes}\r\n\r\n`,
    );
  });
}

function postDeclaredOverCap(sessionId: string, declaredBytes: number): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: boundPort(ctx().server), method: 'POST', path: `/upload/${sessionId}`,
      headers: { 'content-type': 'image/png', 'content-length': declaredBytes },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.write(Buffer.alloc(1024, 0x41));
  });
}

test('a 16MB file past the old 15MB cap uploads and pastes its path', async () => {
  attachFakePty();
  const sixteenMb = 16 * 1024 * 1024;
  const uploaded = await postChunkedUpload(SESSION_ID, sixteenMb);
  assert.equal(uploaded.status, 200);
  const body = uploaded.body as { ok?: boolean; path?: unknown };
  assert.equal(body.ok, true);
  assert.equal(typeof body.path, 'string');
  if (typeof body.path !== 'string') return;
  assert.equal(fs.statSync(body.path).size, sixteenMb);
  assert.deepEqual(ptyWrites, [`\x1b[200~${body.path} \x1b[201~`]);
  fs.rmSync(body.path, { force: true });
});

test('a body past the 200MB cap gets its 413 reason instead of a reset, declared or chunked', async () => {
  attachFakePty();
  const before = listUploads(SESSION_ID).length;
  const overCapReply = { error: 'file is larger than 200mb' };

  const declared = await postDeclaredOverCap(SESSION_ID, MAX_UPLOAD_BYTES + 1024);
  assert.deepEqual(declared, { status: 413, body: overCapReply });

  const chunked = await postChunkedUpload(SESSION_ID, MAX_UPLOAD_BYTES + 4 * 1024 * 1024);
  assert.deepEqual(chunked, { status: 413, body: overCapReply });

  const keptSending = await postDeclaredUploadAndKeepSending(SESSION_ID, MAX_UPLOAD_BYTES + 4 * 1024 * 1024);
  assert.deepEqual(keptSending, { statusLine: 'HTTP/1.1 413 Payload Too Large', socketError: null }, 'a client still sending after the 413 is drained, not reset');

  assert.deepEqual(ptyWrites, [], 'an over-cap upload never pastes');
  assert.equal(await waitForUploadCount(SESSION_ID, before), before, 'the partial file was removed');
  const after = await fetch(`${ctx().base}/upload/no-such-session`, {
    method: 'POST', body: 'x', headers: { 'content-type': 'image/png' },
  });
  assert.equal(after.status, 404, 'server is still alive and routing after the refused uploads');
});

function sendHeadersThenReset(sessionId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(boundPort(ctx().server), '127.0.0.1', () => {
      socket.write(
        `POST /upload/${sessionId} HTTP/1.1\r\n`
        + 'Host: 127.0.0.1\r\n'
        + 'content-type: image/png\r\n'
        + 'content-length: 4096\r\n'
        + 'connection: close\r\n\r\n',
        () => {
          socket.destroy();
          resolve();
        },
      );
    });
    socket.on('error', reject);
  });
}

test('a client that resets right after its headers leaves no orphan file and no wedged stream', async () => {
  attachFakePty();
  const before = listUploads(SESSION_ID).length;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sendHeadersThenReset(SESSION_ID);
  }
  assert.equal(await waitForUploadCount(SESSION_ID, before), before, 'no partial file survived the reset');
  assert.deepEqual(ptyWrites, [], 'an abandoned upload never pastes');

  const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  const res = await fetchAfterReset(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST', body: bytes, headers: { 'content-type': 'image/png' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(ptyWrites, [`\x1b[200~${body.path} \x1b[201~`]);
  fs.rmSync(body.path, { force: true });
});

test('a session with no live terminal is refused 409 and keeps no orphan file', async () => {
  attachFakePty();
  const before = listUploads(SESSION_ID).length;
  detachFakePty();
  const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
    method: 'POST', body: Buffer.from('gif87a'), headers: { 'content-type': 'image/gif' },
  });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'session has no live terminal' });
  assert.equal(await waitForUploadCount(SESSION_ID, before), before, 'an upload nobody can paste is not left behind');
  assert.deepEqual(ptyWrites, []);
});

interface TransferEnd {
  closeCode: number;
  frames: string[];
}

async function transferOf(client: DashboardClient, request: unknown, chunks: readonly Buffer[] = []): Promise<TransferEnd> {
  const socket = await openSocket(client, '/transfer');
  const frames: string[] = [];
  socket.on('message', (frame: Buffer) => frames.push(frame.toString('utf8')));
  const ended = new Promise<TransferEnd>((resolve) => socket.on('close', (closeCode: number) => resolve({ closeCode, frames })));
  socket.send(JSON.stringify(request));
  for (const chunk of chunks) socket.send(chunk);
  return ended;
}

function uploadRequestOf(sizeBytes: number) {
  return { kind: 'upload', sessionId: SESSION_ID, encodedFileName: 'shot.png', contentType: 'image/png', sizeBytes };
}

test('an upload over the transfer socket is delivered once, with the same cap and replies as the route', async () => {
  attachFakePty();
  const client = await dashboardClient(boundPort(ctx().server));
  const halves = [Buffer.from('89504e47', 'hex'), Buffer.from('0d0a1a0a', 'hex')];

  const delivered = await transferOf(client, uploadRequestOf(8), halves);
  assert.equal(delivered.closeCode, 1000);
  assert.equal(JSON.parse(delivered.frames[0] ?? '').status, 200);
  const { path: savedPath } = JSON.parse(delivered.frames.slice(1).join(''));
  assert.deepEqual(fs.readFileSync(savedPath), Buffer.concat(halves));
  assert.deepEqual(ptyWrites, [`\x1b[200~${savedPath} \x1b[201~`]);
  fs.rmSync(savedPath, { force: true });

  const before = listUploads(SESSION_ID).length;
  const overCapChunk = Buffer.alloc(64 * 1024, 0x41);
  const overCapChunks = Array.from({ length: 32 }, () => overCapChunk);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const overCap = await transferOf(client, uploadRequestOf(MAX_UPLOAD_BYTES + 64 * 1024), overCapChunks);
    assert.equal(overCap.closeCode, 1000, 'a refusal sent while the file still streams is delivered, not lost');
    assert.equal(JSON.parse(overCap.frames[0] ?? '').status, 413);
  }

  const cutShort = await openSocket(client, '/transfer');
  cutShort.send(JSON.stringify(uploadRequestOf(8)));
  cutShort.send(Buffer.from('89504e47', 'hex'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  cutShort.terminate();
  assert.equal(await waitForUploadCount(SESSION_ID, before), before, 'a cut upload leaves no file');
  assert.equal(ptyWrites.length, 1, 'a refused or cut upload never pastes');
});

test('the transfer socket needs the page token and origin, and reaches only pictures and uploads', async () => {
  const client = await dashboardClient(boundPort(ctx().server));
  await assert.rejects(openSocket({ ...client, options: { origin: 'http://127.0.0.1:1' } }, '/transfer'), /401/);
  await assert.rejects(openSocket({ ...client, url: (path) => client.url(path).replace(/token=.*/, 'token=wrong') }, '/transfer'), /401/);

  const refusedRequests = [
    { kind: 'picture', filename: '../../control-token' },
    { kind: 'picture', filename: `${'a'.repeat(64)}.html` },
    { ...uploadRequestOf(0), sessionId: '..' },
    { kind: 'settings' },
  ];
  for (const request of refusedRequests) assert.deepEqual(await transferOf(client, request), { closeCode: 1008, frames: [] });
  const missingPicture = await transferOf(client, { kind: 'picture', filename: `${'a'.repeat(64)}.png` });
  assert.equal(JSON.parse(missingPicture.frames[0] ?? '').status, 404);
});

test('dashboard files are sent as their brotli sibling when br is accepted and hashed assets cache as immutable', async () => {
  const assetUrl = `${ctx().base}/assets/${HASHED_ASSET}`;
  const assetText = fs.readFileSync(path.join(ctx().clientDir, 'assets', HASHED_ASSET), 'utf8');

  const compressedAsset = await fetch(assetUrl, { headers: { 'accept-encoding': 'br' } });
  assert.equal(compressedAsset.status, 200);
  assert.equal(compressedAsset.headers.get('content-encoding'), 'br');
  assert.match(compressedAsset.headers.get('content-type') ?? '', /javascript/);
  assert.match(compressedAsset.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(compressedAsset.headers.get('vary'), 'Accept-Encoding');
  assert.equal(await compressedAsset.text(), assetText);

  const plainAsset = await fetch(assetUrl, { headers: { 'accept-encoding': 'gzip, br;q=0' } });
  assert.equal(plainAsset.headers.get('content-encoding'), null);
  assert.match(plainAsset.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(await plainAsset.text(), assetText);

  const shell = await fetch(`${ctx().base}/`, { headers: { 'accept-encoding': 'br' } });
  assert.equal(shell.headers.get('content-encoding'), 'br');
  assert.match(shell.headers.get('content-type') ?? '', /html/);
  assert.doesNotMatch(shell.headers.get('cache-control') ?? '', /immutable/);
  assert.match(await shell.text(), /<p>shell<\/p>/);
});

test('the sweep after an upload keeps files a held message still names', async () => {
  attachFakePty();
  fs.mkdirSync(uploadsDirFor(SESSION_ID), { recursive: true });
  const heldFileName = '2000-01-01T00-00-00-000Z-0a1b2c3d.png';
  fs.writeFileSync(path.join(uploadsDirFor(SESSION_ID), heldFileName), 'held');
  const queued = ctx().session.queueChatMessage('', [heldFileName]);
  assert.equal(queued.ok, true);
  const heldEntry = ctx().session.chatOutboxEntries[0];
  assert.ok(heldEntry);
  assert.equal(ctx().session.chatAttachmentPrefixOf(heldEntry), path.join(uploadsDirFor(SESSION_ID), heldFileName));
  try {
    for (let uploadIndex = 0; uploadIndex < 21; uploadIndex += 1) {
      const res = await fetch(`${ctx().base}/upload/${SESSION_ID}`, {
        method: 'POST', body: Buffer.from('gif87a'), headers: { 'content-type': 'image/gif' },
      });
      assert.equal(res.status, 200);
    }
    await waitForUploadCount(SESSION_ID, 21);
    assert.ok(listUploads(SESSION_ID).includes(heldFileName), 'the sweep spares a file a held message will paste');
  } finally {
    ctx().session.cancelChatMessage(ctx().session.chatOutboxEntries[0]?.entryId ?? '');
  }
});

test('a picture read from a transcript survives a burst of terminal drops on the same session', async () => {
  fs.rmSync(uploadsDirFor(SESSION_ID), { recursive: true, force: true });
  fs.mkdirSync(uploadsDirFor(SESSION_ID), { recursive: true });
  const transcriptPictureName = imageFileNameOf({ mimeType: 'image/png', base64: Buffer.from('picture').toString('base64') }, Date.now());
  fs.writeFileSync(path.join(uploadsDirFor(SESSION_ID), transcriptPictureName), 'picture');
  attachFakePty();
  for (let dropIndex = 0; dropIndex < 21; dropIndex += 1) {
    const dropped = await fetch(`${ctx().base}/upload/${SESSION_ID}`, { method: 'POST', body: Buffer.from('gif87a'), headers: { 'content-type': 'image/gif' } });
    assert.equal(dropped.status, 200);
  }
  await waitForUploadCount(SESSION_ID, 21);
  assert.ok(listUploads(SESSION_ID).includes(transcriptPictureName));
});
