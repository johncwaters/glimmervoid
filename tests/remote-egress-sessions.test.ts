import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../server/backend/backend.ts';
import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createSharedEgressBridgeAuthority } from '../server/sandbox/remote-egress-bridge.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { PLACEHOLDER_TOKEN } from '../session/core/agent-home-core.ts';
import { LINKED_HOME_HEADER, MACHINE_CHILDREN_ROUTE } from '../shared/contracts/machines.ts';
import type { MachineEgressGrant, MachineSpawnRequest } from '../shared/contracts/machines.ts';
import { SHARED_EGRESS_ORIGIN, seedSharedOrigin } from './helpers/egress-harness.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { createMachine, editConfig, endTerminalKeeper, environmentRestorer, mintPairingLink, remoteUrl, REPO_ROOT } from './helpers/machine-pair.ts';
import type { Machine } from './helpers/machine-pair.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

interface CodexProbeReport {
  codexHome: string;
  insideTmp: boolean;
  authExists: boolean;
  authIsSymlink: boolean;
  authMode: number;
  hasConfigToml: boolean;
  containsCanary: boolean;
  httpsProxy: string;
  inheritedGithub: string | null;
  inheritedOpenai: string | null;
}

interface AgyProbeReport {
  envHome: string;
  tokenExists: boolean;
  pluginHooksExists: boolean;
  pluginMcpExists: boolean;
  onboardingExists: boolean;
  gitConfigExists: boolean;
  httpsProxy: string;
  inheritedGithub: string | null;
}

function isTcpPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(port, '127.0.0.1', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => { probe.destroy(); resolve(false); });
  });
}

async function redeemCookie(machine: Machine): Promise<string> {
  const link = mintPairingLink(machine);
  const token = link.split('/pair/')[1] ?? '';
  const response = await fetch(`${remoteUrl(machine)}/pair/${encodeURIComponent(token)}`, { redirect: 'manual' });
  const setCookie = response.headers.getSetCookie().find((entry) => entry.startsWith('glimmervoid_device=')) ?? '';
  return setCookie.split(';')[0] ?? '';
}

function installFakeCodexAndAgy(binDir: string, reportDir: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const codexScript = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (!process.argv.includes('-a')) { console.log('1.0.0'); process.exit(0); }
const codexHome = process.env.CODEX_HOME || '';
const authPath = path.join(codexHome, 'auth.json');
const authStat = fs.lstatSync(authPath, { throwIfNoEntry: false });
const authText = authStat ? fs.readFileSync(authPath, 'utf8') : '';
fs.writeFileSync(${JSON.stringify(path.join(reportDir, 'codex.json'))}, JSON.stringify({
  codexHome,
  insideTmp: path.resolve(codexHome).startsWith(path.resolve(os.tmpdir()) + path.sep),
  authExists: Boolean(authStat),
  authIsSymlink: Boolean(authStat && authStat.isSymbolicLink()),
  authMode: authStat ? (authStat.mode & 0o777) : 0,
  hasConfigToml: fs.existsSync(path.join(codexHome, 'config.toml')),
  containsCanary: authText.includes('CANARY_REMOTE_CODEX'),
  httpsProxy: process.env.HTTPS_PROXY || '',
  inheritedGithub: process.env.GITHUB_TOKEN || null,
  inheritedOpenai: process.env.OPENAI_API_KEY || null,
}));
setInterval(() => {}, 60000);
`;
  const agyScript = `
const fs = require('node:fs');
const path = require('node:path');
if (!process.argv.includes('--settings')) { console.log('1.0.0'); process.exit(0); }
const envHome = process.env.HOME || '';
const pluginDir = path.join(envHome, '.gemini', 'config', 'plugins', 'glimmervoid');
fs.writeFileSync(${JSON.stringify(path.join(reportDir, 'agy.json'))}, JSON.stringify({
  envHome,
  tokenExists: fs.existsSync(path.join(envHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
  pluginHooksExists: fs.existsSync(path.join(pluginDir, 'hooks.json')),
  pluginMcpExists: fs.existsSync(path.join(pluginDir, 'mcp_config.json')),
  onboardingExists: fs.existsSync(path.join(envHome, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json')),
  gitConfigExists: fs.existsSync(path.join(envHome, '.gitconfig')),
  httpsProxy: process.env.HTTPS_PROXY || '',
  inheritedGithub: process.env.GITHUB_TOKEN || null,
}));
setInterval(() => {}, 60000);
`;
  fs.writeFileSync(path.join(binDir, 'fake-codex.cjs'), codexScript);
  fs.writeFileSync(path.join(binDir, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(binDir, 'fake-codex.cjs')}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'fake-agy.cjs'), agyScript);
  fs.writeFileSync(path.join(binDir, 'agy'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(binDir, 'fake-agy.cjs')}' "$@"\n`, { mode: 0o755 });
}

function makeSpawnRequest(childId: string, agent: 'codex' | 'antigravity', egressGrant: MachineEgressGrant): MachineSpawnRequest {
  return {
    childId,
    childName: `egress-${agent}`,
    parent: { id: `parent-${agent}`, name: 'home-parent', skipsPermissions: true, saneYolo: true },
    repositoryKey: 'example/shared',
    integrationBranch: null,
    work: { prompt: 'probe egress home', agent },
    egressGrant,
  };
}

test('real Codex and Antigravity Sessions honor egress homes outside /tmp with plugin, onboarding, scrubbed secrets, sessionSandbox 409, and shutdown cleanup', async (testContext) => {
  const remoteFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-real-session-'));
  const reportDir = path.join(remoteFolder, 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  const fakeOsHome = path.join(remoteFolder, 'os-home');
  fs.mkdirSync(path.join(fakeOsHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeOsHome, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'CANARY_REMOTE_CODEX_ACCESS', refresh_token: 'CANARY_REMOTE_CODEX_REFRESH' } }));
  fs.writeFileSync(path.join(fakeOsHome, '.gitconfig'), '[user]\nname = Remote Test\n');
  const remoteAccountDir = path.join(remoteFolder, 'remote-codex-acct');
  fs.mkdirSync(remoteAccountDir, { recursive: true });
  fs.writeFileSync(path.join(remoteAccountDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'CANARY_REMOTE_ACCOUNT' } }));

  const remoteMachine = await createMachine(remoteFolder, 'remote', ['renderer'], { renderer: SHARED_EGRESS_ORIGIN });
  seedSharedOrigin(remoteFolder, [path.join(remoteFolder, 'projects', 'renderer')]);
  const binDir = path.join(remoteFolder, 'bin');
  installFakeCodexAndAgy(binDir, reportDir);
  editConfig(remoteMachine, (machineConfig) => {
    Object.assign(machineConfig, {
      agentAccounts: [{ id: 'acct-remote', agent: 'codex', label: 'remote', folder: remoteAccountDir }],
      agentAccountDefaults: { codex: 'acct-remote' },
    });
  });

  const restoreEnv = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME', 'HOME', 'PATH', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY');
  process.env.GLIMMERVOID_CONFIG = remoteMachine.configPath;
  process.env.GLIMMERVOID_HOME = remoteMachine.folder;
  process.env.HOME = fakeOsHome;
  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.GITHUB_TOKEN = 'CANARY_INHERITED_GITHUB_TOKEN';
  process.env.OPENAI_API_KEY = 'CANARY_INHERITED_OPENAI_KEY';
  process.env.ANTHROPIC_API_KEY = 'CANARY_INHERITED_ANTHROPIC_KEY';

  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const remoteBackend: Backend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  localServer.on('request', remoteBackend.app);
  await listenOnLoopback(localServer, remoteMachine.localPort);
  remoteBackend.remote.attach(remoteServer);
  await listenOnLoopback(remoteServer, remoteMachine.remotePort);
  remoteBackend.remote.markBound(remoteMachine.remotePort);
  await waitForFsWatchToArm();
  let hasShutDownRemote = false;
  const shutDownRemote = async (): Promise<void> => {
    if (hasShutDownRemote) return;
    hasShutDownRemote = true;
    await settleBackendShutdown(remoteBackend);
    for (const boundServer of [localServer, remoteServer]) { boundServer.closeAllConnections(); await closeServer(boundServer); }
  };
  testContext.after(async () => {
    await shutDownRemote();
    await endTerminalKeeper(remoteMachine);
    restoreEnv();
    fs.rmSync(remoteFolder, { recursive: true, force: true });
  });

  const cookieHeader = await redeemCookie(remoteMachine);
  const homeId = crypto.randomUUID();
  const codexGrant: MachineEgressGrant = {
    grantId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', token: 'codex-grant-secret-token-0123456789', agent: 'codex',
    egressBaseUrl: 'https://home.example.ts.net', hosts: ['chatgpt.com'],
    placeholderAuthJson: JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: PLACEHOLDER_TOKEN, access_token: PLACEHOLDER_TOKEN, refresh_token: PLACEHOLDER_TOKEN } }),
    placeholderEnv: {},
  };
  const agyGrant: MachineEgressGrant = {
    grantId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', token: 'agy-grant-secret-token-01234567890', agent: 'antigravity',
    egressBaseUrl: 'https://home.example.ts.net', hosts: ['cloudcode-pa.googleapis.com', 'www.googleapis.com'],
    placeholderAuthJson: JSON.stringify({ token: { access_token: PLACEHOLDER_TOKEN, expiry: new Date(Date.now() + 3600_000).toISOString() }, auth_method: 'consumer' }),
    placeholderEnv: {},
  };

  const postSpawn = (body: MachineSpawnRequest) => fetch(`${remoteUrl(remoteMachine)}${MACHINE_CHILDREN_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader, [LINKED_HOME_HEADER]: homeId },
    body: JSON.stringify(body),
  });
  const codexReply = await postSpawn(makeSpawnRequest(`agent-spawn-${crypto.randomUUID()}`, 'codex', codexGrant));
  assert.equal(codexReply.status, 200, await codexReply.text());
  const agyReply = await postSpawn(makeSpawnRequest(`agent-spawn-${crypto.randomUUID()}`, 'antigravity', agyGrant));
  assert.equal(agyReply.status, 200, await agyReply.text());

  await waitFor(() => fs.existsSync(path.join(reportDir, 'codex.json')) && fs.existsSync(path.join(reportDir, 'agy.json')), 'fake codex and agy wrote reports', 15_000);
  const codexReport = JSON.parse(fs.readFileSync(path.join(reportDir, 'codex.json'), 'utf8')) as CodexProbeReport;
  const expectedEgressRoot = path.join(remoteMachine.folder, 'agent-homes', 'egress') + path.sep;
  assert.ok(codexReport.codexHome.startsWith(expectedEgressRoot), `expected CODEX_HOME under ${expectedEgressRoot}, got ${codexReport.codexHome}`);
  assert.equal(codexReport.authExists, true);
  assert.equal(codexReport.authIsSymlink, false);
  assert.equal(codexReport.authMode, 0o600);
  assert.equal(codexReport.hasConfigToml, true);
  assert.equal(codexReport.containsCanary, false);
  assert.equal(codexReport.inheritedGithub, null);
  assert.equal(codexReport.inheritedOpenai, null);
  const agyReport = JSON.parse(fs.readFileSync(path.join(reportDir, 'agy.json'), 'utf8')) as AgyProbeReport;
  assert.ok(agyReport.envHome.startsWith(expectedEgressRoot), `expected agy HOME under ${expectedEgressRoot}, got ${agyReport.envHome}`);
  assert.equal(agyReport.tokenExists, true);
  assert.equal(agyReport.pluginHooksExists, true);
  assert.equal(agyReport.pluginMcpExists, true);
  assert.equal(agyReport.onboardingExists, true);
  assert.equal(agyReport.gitConfigExists, true);
  assert.equal(agyReport.inheritedGithub, null);

  const codexProxyPort = Number(new URL(codexReport.httpsProxy).port);
  const agyProxyPort = Number(new URL(agyReport.httpsProxy).port);
  assert.equal(await isTcpPortOpen(codexProxyPort), true);
  assert.equal(await isTcpPortOpen(agyProxyPort), true);

  await shutDownRemote();
  await waitFor(async () => !(await isTcpPortOpen(codexProxyPort)) && !(await isTcpPortOpen(agyProxyPort)), 'child egress bridges closed on server_stopped', 5_000);
  assert.equal(fs.existsSync(codexReport.codexHome), false);
  assert.equal(fs.existsSync(agyReport.envHome), false);

  const sandboxApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, sessionSandbox: true, projects: [{ id: 'p1', name: 'renderer', path: path.join(remoteFolder, 'projects', 'renderer') }] },
    agentSessions: new Map(), listAllSessions: () => [], listBoardSessions: () => [],
    makeSession: () => { throw new Error('sandbox refusal must stop before makeSession'); },
    wireSessionEvents: () => {}, closeSessionDataClients: () => {}, broadcastControl: () => {},
    spawnGate: { run: (task) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    repoClones: { originUrl: async () => SHARED_EGRESS_ORIGIN, cloneRepository: async () => ({ ok: false, error: 'unused' }) },
    sharedEgressAuthority: createSharedEgressBridgeAuthority(),
    logger: { warn: () => {} },
  });
  const sandboxRefused = await sandboxApi.homeChildren.spawn({ homeId, deviceId: 'd1', linkKind: 'hand' }, makeSpawnRequest(`agent-spawn-${crypto.randomUUID()}`, 'codex', codexGrant));
  assert.equal(sandboxRefused.status, 409);
  assert.equal(sandboxRefused.body.ok, false);
});
