import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../server/backend/backend.ts';
import { resolveRemoteEgressMode } from '../server/sandbox/core/remote-egress-core.ts';
import { PLACEHOLDER_TOKEN } from '../session/core/agent-home-core.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { SHARED_EGRESS_ORIGIN, seedSharedOrigin, startMockUpstream } from './helpers/egress-harness.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { LINK_DEADLINE_MS } from './helpers/machine-frames.ts';
import { createMachine, editConfig, endTerminalKeeper, environmentRestorer, mintPairingLink, remoteUrl, REPO_ROOT } from './helpers/machine-pair.ts';
import type { Machine } from './helpers/machine-pair.ts';
import { runningParent, verbsOf, waitDescribing } from './helpers/placed-children.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

const EGRESS_FAKE_CLAUDE = `
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const words = process.argv.slice(2);
if (!words.includes('--settings')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const settingsPath = words[words.indexOf('--settings') + 1];
const conversationId = require('node:crypto').randomUUID();
const transcriptFolder = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude'), 'projects', 'fake');
fs.mkdirSync(transcriptFolder, { recursive: true });
fs.appendFileSync(path.join(transcriptFolder, conversationId + '.jsonl'), '');
const hookBase = /http:[^' ]*\\/hook\\/[^' ]*\\/sessionstart[?]t=[\\w-]+/.exec(fs.readFileSync(settingsPath, 'utf8'))[0].replace('/sessionstart', '');
const postJson = async (base, leaf, body) => {
  const endpointUrl = new URL(base);
  endpointUrl.pathname = endpointUrl.pathname.replace(/\\/$/, '') + '/' + leaf;
  const reply = await fetch(endpointUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + endpointUrl.searchParams.get('t') }, body: JSON.stringify(body) });
  return reply.text();
};
const hook = (event, payload) => postJson(hookBase, event.toLowerCase(), { session_id: conversationId, hook_event_name: event, ...payload });
const callAnthropic = () => new Promise((resolve, reject) => {
  const proxyEndpoint = new URL(process.env.HTTPS_PROXY);
  const socket = net.connect(Number(proxyEndpoint.port), proxyEndpoint.hostname, () => {
    socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\\r\\nHost: api.anthropic.com:443\\r\\n\\r\\n');
  });
  let head = '';
  const onChunk = (chunk) => {
    head += chunk.toString('latin1');
    if (!head.includes('\\r\\n\\r\\n')) return;
    socket.off('data', onChunk);
    const tlsSocket = tls.connect({ socket, servername: 'api.anthropic.com', ca: fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS) });
    tlsSocket.once('secureConnect', () => {
      const apiRequest = http.request({ createConnection: () => tlsSocket, host: 'api.anthropic.com', method: 'POST', path: '/v1/messages', headers: { host: 'api.anthropic.com', authorization: 'Bearer ' + process.env.CLAUDE_CODE_OAUTH_TOKEN } }, (apiResponse) => {
        const chunks = [];
        apiResponse.on('data', (part) => chunks.push(part));
        apiResponse.once('end', () => { tlsSocket.destroy(); resolve({ status: apiResponse.statusCode, body: Buffer.concat(chunks).toString('utf8') }); });
      });
      apiRequest.once('error', reject);
      apiRequest.end('{"hello":"home-egress"}');
    });
    tlsSocket.once('error', reject);
  };
  socket.on('data', onChunk);
  socket.once('error', reject);
});
(async () => {
  await hook('SessionStart', { source: 'startup' });
  await hook('UserPromptSubmit', { prompt: words.at(-1) || '' });
  const apiReply = await callAnthropic();
  const report = JSON.stringify({
    placeholder: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    leakedSecret: JSON.stringify(process.env).includes('e2e-home-'),
    apiStatus: apiReply.status,
    apiBody: apiReply.body,
  });
  await postJson(process.env.GLIMMERVOID_AGENT_URL, 'send', { words: [report] });
  await hook('Stop', {});
})().catch((launchError) => { process.stderr.write(String(launchError)); process.exit(1); });
`;

function installEgressFakeClaude(machine: Machine): void {
  const binFolder = path.join(machine.folder, 'bin');
  fs.mkdirSync(binFolder, { recursive: true });
  fs.writeFileSync(path.join(binFolder, 'fake-claude.cjs'), EGRESS_FAKE_CLAUDE);
  fs.writeFileSync(path.join(binFolder, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(binFolder, 'fake-claude.cjs')}' "$@"\n`, { mode: 0o755 });
}

function startZeroLoginHand(hand: Machine, homeUrl: string, pairingLink: string): { process: ChildProcess; output: () => string; stop: () => Promise<number | null> } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: hand.folder,
    GLIMMERVOID_HOME: hand.folder,
    GLIMMERVOID_CONFIG: hand.configPath,
    GLIMMERVOID_TELEMETRY: '0',
    PATH: [path.join(hand.folder, 'bin'), process.env.PATH].join(path.delimiter),
  };
  for (const key of ['NODE_TEST_CONTEXT', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) delete env[key];
  const dialerProcess = spawn(process.execPath, [path.join(REPO_ROOT, 'bin', 'glimmervoid.ts'), 'machine', 'dial', 'gpu-zero', homeUrl, pairingLink, '--ephemeral'], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [dialerProcess.stdout, dialerProcess.stderr]) stream?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  const exited = new Promise<number | null>((resolve) => { dialerProcess.once('exit', (code) => resolve(code)); });
  return { process: dialerProcess, output: () => output, stop: async () => { if (dialerProcess.exitCode === null && dialerProcess.signalCode === null) dialerProcess.kill('SIGTERM'); return exited; } };
}

async function bootE2eHomeAndHand() {
  const homeFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-e2e-home-'));
  const handFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-e2e-hand-'));
  const homeClaudeDir = path.join(homeFolder, 'claude-login');
  fs.mkdirSync(homeClaudeDir, { recursive: true });
  const homeCredPath = path.join(homeClaudeDir, '.credentials.json');
  fs.writeFileSync(homeCredPath, JSON.stringify({ claudeAiOauth: { accessToken: 'e2e-home-claude-token', refreshToken: 'e2e-home-refresh-secret', expiresAt: Date.now() + 3600_000 } }));
  const home = await createMachine(homeFolder, 'home', ['laptop-notes'], { 'laptop-notes': SHARED_EGRESS_ORIGIN });
  const hand = await createMachine(handFolder, 'hand', ['renderer'], { renderer: SHARED_EGRESS_ORIGIN });
  editConfig(home, (machineConfig) => { machineConfig.remote.publicHost = `127.0.0.1:${home.remotePort}`; });
  seedSharedOrigin(homeFolder, [path.join(homeFolder, 'projects', 'laptop-notes'), path.join(handFolder, 'projects', 'renderer')]);
  installEgressFakeClaude(hand);
  const mockUpstream = await startMockUpstream();
  const restoreEnv = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME', 'CLAUDE_CONFIG_DIR');
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  process.env.CLAUDE_CONFIG_DIR = homeClaudeDir;
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const remoteSockets = new Set<Socket>();
  const homeBackend: Backend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public'), egressUpstream: mockUpstream.upstream });
  localServer.on('request', homeBackend.app);
  await listenOnLoopback(localServer, home.localPort);
  homeBackend.remote.attach(remoteServer);
  remoteServer.on('connection', (socket) => { remoteSockets.add(socket); socket.once('close', () => { remoteSockets.delete(socket); }); });
  await listenOnLoopback(remoteServer, home.remotePort);
  homeBackend.remote.markBound(home.remotePort);
  await waitForFsWatchToArm();
  const dialer = startZeroLoginHand(hand, remoteUrl(home), mintPairingLink(home));
  const teardown = async (): Promise<void> => {
    await dialer.stop();
    await endTerminalKeeper(hand);
    await endTerminalKeeper(home);
    for (const socket of remoteSockets) socket.destroy();
    await settleBackendShutdown(homeBackend);
    for (const server of [localServer, remoteServer]) {
      server.closeAllConnections();
      await closeServer(server);
    }
    await mockUpstream.close();
    restoreEnv();
    fs.rmSync(handFolder, { recursive: true, force: true });
    fs.rmSync(homeFolder, { recursive: true, force: true });
  };
  return { homeBackend, homeCredPath, dialer, teardown };
}

test('dialed-in zero-login hand automatically uses home egress end to end, and local or unconfigured home egress refuses cleanly', async (testContext) => {
  const e2e = await bootE2eHomeAndHand();
  testContext.after(() => e2e.teardown());
  const { parent } = runningParent({ homeBackend: e2e.homeBackend }, testContext);
  const post = verbsOf(parent, { homeBackend: e2e.homeBackend });
  await waitFor(async () => {
    const body = (await post('machines', {})).body as { machines?: Array<{ name?: string; state?: string }> };
    return (body.machines ?? []).some((entry) => entry.name === 'gpu-zero' && entry.state === 'connected');
  }, 'zero-login hand connects', LINK_DEADLINE_MS);

  assert.equal((await post('spawn', { prompt: 'local', egress: 'home' })).status, 400);
  assert.equal(resolveRemoteEgressMode({ requestedEgress: undefined, isDialedHand: false, handLocalAgents: null, agentId: 'claude-code', hasHomeEgressCapability: true }), 'machine');

  const spawned = await post('spawn', { prompt: 'call model via home', machine: 'gpu-zero', agent: 'claude-code' });
  assert.equal(spawned.status, 200, `spawn failed: ${JSON.stringify(spawned.body)} ${e2e.dialer.output()}`);
  const childId = String((spawned.body as { sessionId: string }).sessionId);
  let childReport = '';
  await waitDescribing(async () => {
    const read = await post('read', { child: childId });
    const childEntry = AgentReadReply.parse(read.body).channels.flatMap(({ entries }) => entries).find((entry) => entry.from === 'child' && entry.text.includes('apiStatus'));
    childReport = childEntry?.text ?? '';
    return childReport !== '';
  }, () => `expected child egress report; got: ${childReport} | hand: ${e2e.dialer.output()}`);
  const parsedReport = JSON.parse(childReport.trim()) as { placeholder: string; leakedSecret: boolean; apiStatus: number; apiBody: string };
  assert.equal(parsedReport.placeholder, PLACEHOLDER_TOKEN);
  assert.equal(parsedReport.leakedSecret, false);
  assert.equal(parsedReport.apiStatus, 200);
  assert.ok(parsedReport.apiBody.includes('Bearer e2e-home-claude-token'));
  assert.ok(parsedReport.apiBody.includes('home-egress'));
  assert.equal((await post('close', { child: childId, discard: true })).status, 200);

  fs.rmSync(e2e.homeCredPath);
  assert.equal((await post('spawn', { prompt: 'needs home login', machine: 'gpu-zero', agent: 'claude-code', egress: 'home' })).status, 409);
  assert.equal((await post('spawn', { prompt: 'shell agent', machine: 'gpu-zero', agent: 'opencode', egress: 'home' })).status, 400);
});
