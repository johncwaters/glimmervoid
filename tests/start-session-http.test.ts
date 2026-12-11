import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackendHttpApp } from '../server/backend/backend-http.ts';
import type { BackendHttpDependencies } from '../server/backend/backend-http.ts';
import { createPackLaunchers } from '../server/packs/launchers.ts';
import { createPackStore } from '../server/packs/pack-store.ts';
import { runStartCli } from '../server/start-cli.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

const PAGE_TOKEN = 'start-session-page-token';

type StartedRequest = {
  name: string;
  path: string;
  agent: string;
  prompt: string;
  dangerouslySkipPermissions: boolean;
  saneYolo: boolean;
};

function makeHarness({
  homeDir,
  remotePort = null,
  skipsPermissionsByDefault = false,
  existingSessionNames = [],
}: {
  homeDir: string;
  remotePort?: number | null;
  skipsPermissionsByDefault?: boolean;
  existingSessionNames?: string[];
}) {
  const startedRequests: StartedRequest[] = [];
  const packStore = createPackStore({
    homeDir,
    frameSecret: crypto.randomBytes(32),
    statePath: path.join(homeDir, 'packs-state.json'),
    env: process.env,
    log: { warn: () => {} },
    reloadDebounceMs: 10,
  });
  const packLaunchers = createPackLaunchers({
    packStore,
    projectPaths: () => [],
    originUrl: async () => null,
    operatorSaneYolo: () => true,
    onResolved: () => {},
    log: { warn: () => {} },
    runsPath: null,
    isSessionLive: () => true,
    liveSessionNames: () => existingSessionNames,
    maxScheduledSessions: () => 3,
    timezone: () => 'UTC',
  });
  packLaunchers.attachSessionStarter(async (launchRequest) => {
    startedRequests.push(launchRequest);
    return { ok: true, sessionId: `session-${startedRequests.length}` };
  });

  const dependencies: BackendHttpDependencies = {
    staticDir: null,
    remote: { allowedOrigins: [] },
    remoteAuth: null,
    allowedHosts: [],
    listenerPortsFor: (socket) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []),
    pageToken: PAGE_TOKEN,
    remoteListenerPort: () => remotePort,
    tokenMatches: (presented) => presented === PAGE_TOKEN,
    startCliSession: (input) => packLaunchers.startCliSession({ ...input, skipsPermissionsByDefault }),
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    logger: { warn: () => {} },
  };
  return { dependencies, startedRequests, packLaunchers };
}

async function startHarnessServer(dependencies: BackendHttpDependencies): Promise<{ server: Server; baseUrl: string; port: number }> {
  const server = http.createServer(createBackendHttpApp(dependencies));
  await listenOnLoopback(server);
  const port = boundPort(server);
  return { server, baseUrl: `http://127.0.0.1:${port}`, port };
}

async function stopHarnessServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await closeServer(server);
}

function postStartSession(baseUrl: string, { token, ...payload }: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  const tokenHeader: Record<string, string> = typeof token === 'string' ? { 'x-glimmervoid-page-token': token } : {};
  return fetch(`${baseUrl}/start-session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...tokenHeader, ...headers },
    body: JSON.stringify(payload),
  });
}

test('loopback POST /start-session without Origin starts a session with machine default permissions', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-http-'));
  const projectDir = path.join(scratchDir, 'demo-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const harness = makeHarness({ homeDir: scratchDir, skipsPermissionsByDefault: false, existingSessionNames: ['review 412'] });
  const { server, baseUrl } = await startHarnessServer(harness.dependencies);
  try {
    const response = await postStartSession(baseUrl, {
      token: PAGE_TOKEN,
      project: projectDir,
      name: 'review 412',
      agent: 'codex',
      prompt: 'Review PR #412',
      dangerouslySkipPermissions: true,
      saneYolo: true,
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; sessionId?: string };
    assert.deepEqual(body, { ok: true, sessionId: 'session-1' });
    assert.equal(harness.startedRequests.length, 1);
    assert.deepEqual(harness.startedRequests[0], {
      name: 'review 412 (2)',
      path: projectDir,
      agent: 'codex',
      prompt: 'Review PR #412',
      dangerouslySkipPermissions: false,
      saneYolo: false,
    });
  } finally {
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('POST /start-session refuses a wrong or missing page token', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-token-'));
  const projectDir = path.join(scratchDir, 'demo-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const harness = makeHarness({ homeDir: scratchDir });
  const { server, baseUrl } = await startHarnessServer(harness.dependencies);
  try {
    const wrongToken = await postStartSession(baseUrl, { token: 'wrong-token', project: projectDir, prompt: 'Hello' });
    assert.equal(wrongToken.status, 403);
    const missingToken = await postStartSession(baseUrl, { project: projectDir, prompt: 'Hello' });
    assert.equal(missingToken.status, 403);
    assert.equal(harness.startedRequests.length, 0);
  } finally {
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('POST /start-session refuses a disallowed Origin header and accepts no Origin', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-origin-'));
  const projectDir = path.join(scratchDir, 'demo-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const harness = makeHarness({ homeDir: scratchDir });
  const { server, baseUrl } = await startHarnessServer(harness.dependencies);
  try {
    const evilOrigin = await postStartSession(
      baseUrl,
      { token: PAGE_TOKEN, project: projectDir, prompt: 'Hello' },
      { origin: 'https://evil.example' },
    );
    assert.equal(evilOrigin.status, 403);
    const otherPortOrigin = await postStartSession(
      baseUrl,
      { token: PAGE_TOKEN, project: projectDir, prompt: 'Hello' },
      { origin: 'http://localhost:5999' },
    );
    assert.equal(otherPortOrigin.status, 403);
    assert.equal(harness.startedRequests.length, 0);
  } finally {
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('POST /start-session refuses requests arriving on the remote listener port', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-remote-'));
  const projectDir = path.join(scratchDir, 'demo-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const server = http.createServer();
  await listenOnLoopback(server);
  const port = boundPort(server);
  const harness = makeHarness({ homeDir: scratchDir, remotePort: port });
  server.on('request', createBackendHttpApp(harness.dependencies));
  try {
    const response = await postStartSession(`http://127.0.0.1:${port}`, {
      token: PAGE_TOKEN,
      project: projectDir,
      prompt: 'Hello',
    });
    assert.equal(response.status, 403);
    assert.equal(harness.startedRequests.length, 0);
  } finally {
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('POST /start-session refuses an unknown project or overlong prompt with a reason', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-unknown-'));
  const missingFolder = path.join(scratchDir, 'does-not-exist');
  const existingFolder = path.join(scratchDir, 'exists');
  fs.mkdirSync(existingFolder, { recursive: true });
  const harness = makeHarness({ homeDir: scratchDir });
  const { server, baseUrl } = await startHarnessServer(harness.dependencies);
  try {
    const missingFolderReply = await postStartSession(baseUrl, { token: PAGE_TOKEN, project: missingFolder, prompt: 'Hello' });
    assert.equal(missingFolderReply.ok, false);
    assert.equal(missingFolderReply.status, 400);
    const missingFolderBody = await missingFolderReply.json() as { ok: boolean; error?: string };
    assert.equal(missingFolderBody.ok, false);
    assert.ok(typeof missingFolderBody.error === 'string' && missingFolderBody.error.includes('does not exist'));

    const unknownRepoReply = await postStartSession(baseUrl, { token: PAGE_TOKEN, project: 'example-org/unknown-repo', prompt: 'Hello' });
    assert.equal(unknownRepoReply.ok, false);
    assert.equal(unknownRepoReply.status, 400);
    const unknownRepoBody = await unknownRepoReply.json() as { ok: boolean; error?: string };
    assert.equal(unknownRepoBody.ok, false);
    assert.ok(typeof unknownRepoBody.error === 'string' && unknownRepoBody.error.includes('example-org/unknown-repo'));

    const longPromptReply = await postStartSession(baseUrl, { token: PAGE_TOKEN, project: existingFolder, prompt: 'a'.repeat(4001) });
    assert.equal(longPromptReply.ok, false);
    assert.equal(longPromptReply.status, 400);
    const longPromptBody = await longPromptReply.json() as { ok: boolean; error?: string };
    assert.equal(longPromptBody.ok, false);
    assert.ok(typeof longPromptBody.error === 'string' && longPromptBody.error.includes('4000'));

    assert.equal(harness.startedRequests.length, 0);
  } finally {
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('runStartCli reads /control-token, posts /start-session, and returns 0 or 1', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-start-cli-'));
  const projectDir = path.join(scratchDir, 'demo-repo');
  const missingDir = path.join(scratchDir, 'missing-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const harness = makeHarness({ homeDir: scratchDir });
  const { server, port } = await startHarnessServer(harness.dependencies);
  const previousPort = process.env.GLIMMERVOID_PORT;
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  process.env.GLIMMERVOID_PORT = String(port);
  console.log = (...values: unknown[]) => { stdoutLines.push(values.map(String).join(' ')); };
  console.error = (...values: unknown[]) => { stderrLines.push(values.map(String).join(' ')); };
  try {
    const okExitCode = await runStartCli({ project: projectDir, name: 'cron run', agent: 'codex', prompt: 'Review PR #412' });
    assert.equal(okExitCode, 0);
    assert.deepEqual(stdoutLines, ['session-1']);
    assert.equal(harness.startedRequests.length, 1);

    const previousCwd = process.cwd();
    process.chdir(scratchDir);
    const bareRelativeExitCode = await runStartCli({ project: 'demo-repo', prompt: 'Review PR #412' }).finally(() => process.chdir(previousCwd));
    assert.equal(bareRelativeExitCode, 0);
    assert.equal(harness.startedRequests.length, 2);

    const failExitCode = await runStartCli({ project: missingDir, prompt: 'Review PR #412' });
    assert.equal(failExitCode, 1);
    assert.ok(stderrLines.some((line) => line.includes('does not exist')));
  } finally {
    console.log = originalLog;
    console.error = originalError;
    if (previousPort === undefined) delete process.env.GLIMMERVOID_PORT;
    if (previousPort !== undefined) process.env.GLIMMERVOID_PORT = previousPort;
    await harness.packLaunchers.stop();
    await stopHarnessServer(server);
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});
