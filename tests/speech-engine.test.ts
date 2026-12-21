import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackendHttpApp } from '../server/backend/backend-http.ts';
import type { BackendHttpDependencies } from '../server/backend/backend-http.ts';
import { execFileSync, spawn } from '../server/child-process-safe.ts';
import type { SpeechCatalog } from '../server/speech/core/speech-engine-core.ts';
import { createSpeechEngine } from '../server/speech/speech-engine.ts';
import { createSpeechInstaller } from '../server/speech/speech-install.ts';
import { SPEECH_INSTALL_ROUTE, SPEECH_LANGUAGE_HEADER, SPEECH_SAMPLE_RATE_HZ, SPEECH_STATUS_ROUTE, SPEECH_TRANSCRIBE_ROUTE, SpeechEngineStatus } from '../shared/contracts/speech.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

const PAGE_TOKEN = 'speech-page-token';
const MODEL_BYTES = Buffer.from('a stand-in model file');
const STAND_IN_SERVER = `
const http = require('node:http');
const argumentAfter = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const port = Number(argumentAfter('--port'));
const requestPath = argumentAfter('--request-path');
const readyAtMs = Date.now() + Number(process.env.SPEECH_STAND_IN_START_MS ?? 0);
http.createServer((req, res) => {
  if (!req.url.startsWith(requestPath + '/') || Date.now() < readyAtMs) { res.writeHead(404); res.end(); return; }
  if (req.url === requestPath + '/health') { res.end('{"status":"ok"}'); return; }
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const language = /name="language"\\r\\n\\r\\n(\\w+)/.exec(body)?.[1];
    res.end(JSON.stringify({ text: ' heard in ' + language + ' [BLANK_AUDIO]\\n' }));
  });
}).listen(port, '127.0.0.1');
`;

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function speechWav(sampleCount: number): Buffer {
  const wav = Buffer.alloc(44 + sampleCount * 2);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SPEECH_SAMPLE_RATE_HZ, 24);
  wav.writeUInt32LE(SPEECH_SAMPLE_RATE_HZ * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(sampleCount * 2, 40);
  return wav;
}

function packEngineArchive(workDir: string): Buffer {
  const packedDir = path.join(workDir, 'packed', 'engine');
  fs.mkdirSync(packedDir, { recursive: true });
  fs.writeFileSync(path.join(packedDir, 'whisper-server'), STAND_IN_SERVER);
  const archivePath = path.join(workDir, 'engine.tar.gz');
  execFileSync('tar', ['-czf', archivePath, '-C', path.join(workDir, 'packed'), 'engine']);
  return fs.readFileSync(archivePath);
}

async function startDownloadSite(files: Record<string, Buffer>): Promise<{ server: Server; base: string }> {
  const server = http.createServer((request, response) => {
    const file = files[request.url ?? ''];
    response.writeHead(file ? 200 : 404);
    response.end(file);
  });
  await listenOnLoopback(server);
  return { server, base: `http://127.0.0.1:${boundPort(server)}` };
}

function catalogFor(base: string, archive: Buffer, modelSha256: string): SpeechCatalog {
  return {
    engineFolderName: 'whisper-test',
    engineArchiveFor: () => ({ archiveName: 'engine.tar.gz', url: `${base}/engine.tar.gz`, bytes: archive.length, sha256: sha256Of(archive), serverPathInArchive: 'engine/whisper-server' }),
    modelFileFor: () => ({ url: `${base}/model.bin`, bytes: MODEL_BYTES.length, sha256: modelSha256 }),
  };
}

function appDependencies(overrides: Partial<BackendHttpDependencies>): BackendHttpDependencies {
  return {
    staticDir: null,
    remote: { allowedOrigins: [] },
    remoteAuth: null,
    allowedHosts: [],
    listenerPortsFor: (socket) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []),
    pageToken: PAGE_TOKEN,
    tokenMatches: (presented) => presented === PAGE_TOKEN,
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    logger: { warn: () => {} },
    ...overrides,
  };
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await closeServer(server);
}

test('a download that does not match its pinned sha256 is deleted and never installed', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-engine-test-'));
  const archive = packEngineArchive(workDir);
  const site = await startDownloadSite({ '/engine.tar.gz': archive, '/model.bin': MODEL_BYTES });
  const speechDir = path.join(workDir, 'speech');
  try {
    const installer = createSpeechInstaller({ speechDir, catalog: catalogFor(site.base, archive, sha256Of(Buffer.from('another model'))) });
    const firstInstall = installer.install('base.en');
    assert.equal((await installer.startInstall('small.en')).phase, 'installing');
    assert.equal((await installer.readStatus('small.en')).phase, 'installing', 'a model asked for during another install waits its turn');
    const status = await firstInstall;
    assert.equal((await installer.install('small.en')).phase, 'failed');
    assert.equal(status.phase, 'failed');
    assert.equal(status.trouble, 'checksum-mismatch');
    assert.deepEqual(fs.readdirSync(path.join(speechDir, 'models')), []);
    fs.writeFileSync(installer.modelPathOf('base.en'), 'a file of another size');
    assert.equal((await installer.readStatus('base.en')).phase, 'failed');
    const engine = createSpeechEngine({ installer, readModel: () => 'base.en' });
    assert.deepEqual(await engine.transcribe(speechWav(160), 'en'), { trouble: 'not-installed' });
  } finally {
    await stopServer(site.server);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('an installed engine transcribes a phrase posted to the speech route and refuses a request without the page token or with other audio', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-engine-test-'));
  const archive = packEngineArchive(workDir);
  const site = await startDownloadSite({ '/engine.tar.gz': archive, '/model.bin': MODEL_BYTES });
  const installer = createSpeechInstaller({ speechDir: path.join(workDir, 'speech'), catalog: catalogFor(site.base, archive, sha256Of(MODEL_BYTES)) });
  const engine = createSpeechEngine({ installer, readModel: () => 'base.en', launchServer: (binaryPath, args) => spawn(process.execPath, [binaryPath, ...args], { stdio: 'ignore' }) });
  const dashboard = http.createServer(createBackendHttpApp(appDependencies({ speech: { transcribe: engine.transcribe, readStatus: () => installer.readStatus('base.en'), startInstall: () => installer.startInstall('base.en') } })));
  await listenOnLoopback(dashboard);
  const base = `http://127.0.0.1:${boundPort(dashboard)}`;
  const postPhrase = (body: Buffer, headers: Record<string, string> = {}) => fetch(`${base}${SPEECH_TRANSCRIBE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav', origin: base, 'x-glimmervoid-page-token': PAGE_TOKEN, [SPEECH_LANGUAGE_HEADER]: 'de', ...headers },
    body: new Uint8Array(body),
  });
  try {
    const postTo = (route: string) => fetch(`${base}${route}`, { method: 'POST', headers: { origin: base, 'x-glimmervoid-page-token': PAGE_TOKEN } });
    assert.equal((await postTo(SPEECH_INSTALL_ROUTE)).status, 200);
    let status = SpeechEngineStatus.parse(await (await postTo(SPEECH_STATUS_ROUTE)).json());
    while (status.phase === 'installing') status = SpeechEngineStatus.parse(await (await postTo(SPEECH_STATUS_ROUTE)).json());
    assert.equal(status.phase, 'ready');

    const heard = await postPhrase(speechWav(1600));
    assert.equal(heard.status, 200);
    assert.deepEqual(await heard.json(), { text: 'heard in de' });

    assert.equal((await postPhrase(speechWav(1600), { 'x-glimmervoid-page-token': 'wrong' })).status, 403);
    assert.equal((await postPhrase(speechWav(1600), { origin: 'http://127.0.0.1:1' })).status, 403);
    assert.deepEqual(await (await postPhrase(Buffer.from('not a wav file at all, only some text that is long enough'))).json(), { trouble: 'bad-audio' });
    assert.equal((await postPhrase(speechWav(600_000))).status, 413);
  } finally {
    engine.stop();
    await stopServer(dashboard);
    await stopServer(site.server);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('stopping the engine while it is still starting leaves no engine process behind', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-engine-test-'));
  const archive = packEngineArchive(workDir);
  const site = await startDownloadSite({ '/engine.tar.gz': archive, '/model.bin': MODEL_BYTES });
  const installer = createSpeechInstaller({ speechDir: path.join(workDir, 'speech'), catalog: catalogFor(site.base, archive, sha256Of(MODEL_BYTES)) });
  const launched: ReturnType<typeof spawn>[] = [];
  const engine = createSpeechEngine({
    installer,
    readModel: () => 'base.en',
    launchServer: (binaryPath, args) => {
      const child = spawn(process.execPath, [binaryPath, ...args], { stdio: 'ignore', env: { ...process.env, SPEECH_STAND_IN_START_MS: '60000' } });
      launched.push(child);
      return child;
    },
  });
  try {
    await installer.install('base.en');
    const reply = engine.transcribe(speechWav(1600), 'en');
    while (launched.length === 0) await new Promise((resolve) => { setTimeout(resolve, 10); });
    const hasExited = new Promise((resolve) => { launched[0].once('exit', resolve); });
    engine.stop();
    assert.deepEqual(await reply, { trouble: 'engine-failed' });
    await hasExited;
    assert.deepEqual(await engine.transcribe(speechWav(1600), 'en'), { trouble: 'engine-failed' });
    assert.equal(launched.length, 1);
  } finally {
    await stopServer(site.server);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
