import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../../server/backend/backend.ts';
import { registerBootPackAgents } from '../../server/packs/register-boot-pack-agents.ts';
import { setCustomAgents } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import { isRecord } from '../../shared/coerce.ts';
import { STATES } from '../../shared/states.ts';
import { installApprovedAgentPack } from './approved-agent-pack.ts';
import { git } from './git-fixture.ts';
import { closeServer, listenOnLoopback } from './http-server.ts';
import { agentIngressBase, settleBackendShutdown } from './lanes.ts';
import type { Backend } from './lanes.ts';
import { isolateTranscriptHomes } from './transcript-homes.ts';
import { waitFor } from './wait-for.ts';

const AGENT_DEADLINE_MS = 8_000;
const PACK_AGENT_ID = 'packed-agent';

const sessionOf = (backend: Backend, id: string): Session => backend.getSession(id) ?? assert.fail(`${id} is not on the server`);
const post = async (backend: Backend, session: Session, verb: string, body: object): Promise<Record<string, unknown>> => {
  const reply = await fetch(`${await agentIngressBase(backend)}/agent/${session.id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.agentToken}` }, body: JSON.stringify(body) });
  const answer: unknown = await reply.json();
  return isRecord(answer) ? answer : assert.fail(`${verb} answered ${JSON.stringify(answer)}`);
};
const spawnUnder = async (backend: Backend, lead: Session, request: { name: string; prompt: string; agent?: string }): Promise<string> => {
  const spawned = await post(backend, lead, 'spawn', request);
  return typeof spawned.sessionId === 'string' ? spawned.sessionId : assert.fail(JSON.stringify(spawned));
};

async function restartableServer<Agents>(testContext: TestContext, installAgents: (binFolder: string) => Agents, leadAgent = 'claude-code') {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-child-restart-')));
  const projectPath = path.join(folder, 'project');
  const homeFolder = path.join(folder, 'home');
  fs.mkdirSync(projectPath);
  fs.mkdirSync(homeFolder);
  git(['init', '-q', '-b', 'main'], projectPath);
  git(['commit', '-q', '--allow-empty', '-m', 'first'], projectPath);
  const configPath = path.join(folder, 'config.json');
  const editConfig = (edit: (config: Record<string, unknown>) => void) => {
    const config: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(isRecord(config), 'the config file holds an object');
    edit(config);
    fs.writeFileSync(configPath, JSON.stringify(config));
  };
  fs.writeFileSync(configPath, JSON.stringify({ checkForUpdates: false, sessionMemoryReserveMB: 0, projects: [{ id: 'lead', name: 'lead', path: projectPath, agent: leadAgent }], repoRoots: [] }));
  const previousEnvironment = { GLIMMERVOID_CONFIG: process.env.GLIMMERVOID_CONFIG, PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const restoreTranscriptHomes = isolateTranscriptHomes(folder);
  const agents = installAgents(path.join(folder, 'bin'));
  const removeAgentPack = await installApprovedAgentPack('packed', { id: PACK_AGENT_ID, label: 'Packed', command: 'node', args: ['-e', 'setInterval(() => {}, 1000)'] });
  process.env.GLIMMERVOID_CONFIG = configPath;
  process.env.HOME = homeFolder;
  process.env.USERPROFILE = homeFolder;
  process.env.PATH = [path.join(folder, 'bin'), process.env.PATH].join(path.delimiter);

  let livePort = 0;
  let live: { backend: Backend; server: http.Server } | null = null;
  const stop = async (options?: Parameters<Backend['shutdown']>[0]) => {
    if (live === null) return;
    const { backend, server } = live;
    live = null;
    await settleBackendShutdown(backend, options);
    server.closeAllConnections();
    await closeServer(server);
  };
  const boot = async ({ isOnNewPort = false } = {}): Promise<Backend> => {
    setCustomAgents([]);
    await registerBootPackAgents();
    const server = http.createServer();
    const backend = createBackend(server, { staticDir: null });
    server.on('request', backend.app);
    live = { backend, server };
    livePort = await listenOnLoopback(server, isOnNewPort ? 0 : livePort);
    return backend;
  };
  testContext.after(async () => {
    await stop();
    removeAgentPack();
    setCustomAgents([]);
    restoreTranscriptHomes();
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      if (value !== undefined) process.env[name] = value;
    }
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  return { ...agents, folder, editConfig, removeAgentPack, boot, stop, port: () => livePort };
}

async function workingLead(backend: Backend) {
  const lead = sessionOf(backend, 'lead');
  await lead.start();
  await waitFor(() => lead.state === STATES.RUNNING, 'the lead is mid-turn', AGENT_DEADLINE_MS);
  const spawnChild = (name: string, prompt: string, agent?: string): Promise<string> => spawnUnder(backend, lead, { name, prompt, agent });
  return { lead, spawnChild };
}

export { AGENT_DEADLINE_MS, PACK_AGENT_ID, post, restartableServer, sessionOf, spawnUnder, workingLead };
