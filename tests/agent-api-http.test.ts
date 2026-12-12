import './helpers/isolate-home.ts';
import { unreadNoticeFlagPath } from '../detection/settings-injector.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchArgsFor } from '../shared/agent-models-core.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import { runAgentApiCli } from '../server/agent-api-cli.ts';
import { stableLauncherPath } from '../server/runtime-paths.ts';
import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createFileClaims } from '../server/file-claims.ts';
import { AgentClaimReply } from '../shared/contracts/file-claims.ts';
import type { AgentApiWiringOptions } from '../server/agent-api/agent-api-context.ts';
import { createRaceLauncher } from '../server/race/race-launch.ts';
import { createWargamesLauncher } from '../server/wargames/wargames-launch.ts';
import { createReviewWiring } from '../server/review/review-wiring.ts';
import { RaceRecord } from '../shared/contracts/race.ts';
import type { RaceSpec } from '../shared/contracts/race.ts';
import { WARGAMES_SEAT_IDS, WargamesMatchSummary } from '../shared/contracts/wargames.ts';
import type { WargamesMatchSpec } from '../shared/contracts/wargames.ts';
import { ensureSessionTempFolder } from '../server/session-temp/session-temp.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createMemoryAdmission, createSpawnGate } from '../server/spawn-gate.ts';
import { memoryReserveBytes } from '../server/core/memory-admission-core.ts';
import { sessionIdFromBranch } from '../server/core/branch-gc-core.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { describePushLanding, parseAgentVerb, REFUSAL_REASON } from '../server/core/agent-api-core.ts';
import { SPAWNED_SESSIONS_DEFAULT } from '../shared/settings-ranges.ts';
import { AGENT_API_VERBS, AGENT_REPLY_SCHEMAS, AGENT_URL_ENV, STILL_RUNNING_VERBS, AgentLimitsReply, AgentReadReply, AgentReviewDetailReply, AgentReviewsReply } from '../shared/contracts/session.ts';
import { AgentWakeReply } from '../shared/contracts/wakes.ts';
import { TeamReviewStatus } from '../shared/contracts/team-review.ts';
import { createSessionEventWiring } from '../server/session/session-event-wiring.ts';
import { createBudgetSessionPauser } from '../server/session/session-budget-pause.ts';
import { createBackendHealth } from '../server/backend/backend-health.ts';
import { createBackendWebSockets } from '../server/backend/backend-websockets.ts';
import { DATA_ATTACH_OUTPUT_PARAM, DATA_ATTACH_PAUSED_OUTPUT } from '../shared/contracts/data-messages.ts';
import WebSocket from 'ws';
import { projectSessionCard } from '../session/core/snapshot-projection.ts';
import { Session } from '../session/sessions.ts';
import type { SessionOptions } from '../session/sessions.ts';
import { SessionCardFields } from '../shared/contracts/index.ts';
import { DEFAULT_CONFIG, glimmervoidHomeDir } from '../server/config-store.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import { TraceRecord } from '../shared/contracts/trace.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../server/config-store.ts';
import type { AgentAccount } from '../shared/contracts/agent-accounts.ts';
import { STATES } from '../shared/states.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../shared/timer-deps.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { plainSession } from './helpers/fake-session.ts';
import { connectControl, controlDeps, createControlServer, testConfigStore } from './helpers/control-harness.ts';
import { hasGit, git } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { waitFor } from './helpers/wait-for.ts';
import { SUBMIT_DELAY_MS } from '../session/core/input-delivery-core.ts';
import { WAKE_TURN_START_TIMEOUT_MS } from '../server/core/child-channel-core.ts';
import { HookRouter } from '../detection/hook-source.ts';
import { parseRecording } from '../detection/replay.ts';
import { hookProfileOf, resolveAdapter } from '../session/adapters/index.ts';

const SESSION_ID = 'agent-api-session';
const STAND_IN_AGENT_ID = 'stand-in';
const GIT = hasGit();

interface BootedBackend {
  tmpDir: string;
  server: Server;
  backend: Backend;
  base: string;
  token: string;
}

const booted: { enabled: BootedBackend | null; prevEnv: string | undefined } = {
  enabled: null,
  prevEnv: undefined,
};

function enabledBackend(): BootedBackend {
  if (!booted.enabled) throw new Error('the enabled backend was never booted');
  return booted.enabled;
}

async function boot(prefix: string): Promise<BootedBackend> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    projects: [{ id: SESSION_ID, name: 'agent api', path: projectDir }],
    repoRoots: [],
    autoResume: false,
    customAgents: [{ id: STAND_IN_AGENT_ID, label: 'Stand-in', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }],
    secrets: { byProject: { [projectDir]: { RUN_TOKEN: { isAllowed: true }, UNWRITTEN_TOKEN: { isAllowed: true }, DENIED_TOKEN: { isAllowed: false } } } },
  }, null, 2), 'utf8');
  process.env.GLIMMERVOID_CONFIG = cfgPath;

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);

  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the boot loop created the configured session');
  session._hooks.inject();
  const token = session.agentToken;
  assert.ok(token, 'the session was minted an agent token');

  return { tmpDir, server, backend, base: await agentIngressBase(backend), token };
}

async function teardown(context: BootedBackend | null): Promise<void> {
  if (!context) return;
  await settleBackendShutdown(context.backend);
  context.server.closeAllConnections();
  await closeServer(context.server);
  fs.rmSync(context.tmpDir, { recursive: true, force: true });
}

function readTraceRecords(filePath: string): TraceRecord[] {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map((line) => TraceRecord.parse(JSON.parse(line)));
}

function post(base: string, verb: string, body: unknown, token: string | null): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/agent/${SESSION_ID}/${verb}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test.before(async () => {
  booted.prevEnv = process.env.GLIMMERVOID_CONFIG;
  booted.enabled = await boot('glimmervoid-agentapi-on-');
});

test.after(async () => {
  await teardown(booted.enabled);
  if (booted.prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (booted.prevEnv != null) process.env.GLIMMERVOID_CONFIG = booted.prevEnv;
});

test('secrets run hands the command only the allowed values in the env file, and exits with its code', async () => {
  const { base, token, tmpDir } = enabledBackend();
  const projectDir = path.join(tmpDir, 'project');
  fs.writeFileSync(path.join(projectDir, '.env.local'), 'RUN_TOKEN=run-value\nDENIED_TOKEN=denied-value\nUNLISTED_TOKEN=unlisted-value\n', 'utf8');
  const previousAgentUrl = process.env[AGENT_URL_ENV];
  process.env[AGENT_URL_ENV] = `${base}/agent/${SESSION_ID}?t=${token}`;
  const seenPath = path.join(tmpDir, 'seen.json');
  const reportEnvironment = `require('node:fs').writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify([process.env.RUN_TOKEN, process.env.DENIED_TOKEN, process.env.UNLISTED_TOKEN, process.env.UNWRITTEN_TOKEN])); process.exit(7)`;
  try {
    assert.equal(await runAgentApiCli(['secrets', 'run', '--', stableLauncherPath(), '-e', reportEnvironment]), 7);
    assert.deepEqual(JSON.parse(fs.readFileSync(seenPath, 'utf8')), ['run-value', null, null, null]);
    const reply = await post(base, 'secrets', {}, token);
    assert.deepEqual(await reply.json(), { ok: true, valuesByName: { RUN_TOKEN: 'run-value' }, missingNames: ['UNWRITTEN_TOKEN'] });
  } finally {
    if (previousAgentUrl === undefined) delete process.env[AGENT_URL_ENV];
    if (previousAgentUrl !== undefined) process.env[AGENT_URL_ENV] = previousAgentUrl;
    fs.rmSync(path.join(projectDir, '.env.local'), { force: true });
  }
});

test('one Ctrl-C to the terminal reaches a command under secrets run once, so it can stop cleanly', { skip: process.platform === 'win32' }, async (testContext) => {
  const { base, token } = enabledBackend();
  const countInterrupts = "let interrupts = 0; process.on('SIGINT', () => { interrupts += 1; if (interrupts > 1) process.exit(130); setTimeout(() => process.exit(0), 300); }); console.log('ready'); setInterval(() => {}, 1000);";
  const wrapper = spawn(stableLauncherPath(), [path.join(import.meta.dirname, '..', 'bin', 'glimmervoid.ts'), 'secrets', 'run', '--', stableLauncherPath(), '-e', countInterrupts], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, [AGENT_URL_ENV]: `${base}/agent/${SESSION_ID}?t=${token}` },
  });
  testContext.after(() => {
    if (!wrapper.pid) return;
    try { process.kill(-wrapper.pid, 'SIGKILL'); } catch (error) { assert.match(String(error), /ESRCH/); }
  });
  const [readyChunk] = await once(wrapper.stdout, 'data');
  assert.match(String(readyChunk), /ready/);
  assert.ok(wrapper.pid);
  process.kill(-wrapper.pid, 'SIGINT');
  const [exitCode] = await once(wrapper, 'exit');
  assert.equal(exitCode, 0, 'the command got one SIGINT and exited on its own');
});

test('exactly the still-running verbs answer a ticketed still-running reply and take that ticket back, so the CLI resends only where the server collects', () => {
  const ticket = '3b241101-e2bb-4255-8caf-4136c566a962';
  const stillRunningReply = { ok: true, finished: false, ticket, note: 'still running' };
  const verbsAnsweringStillRunning = AGENT_API_VERBS.filter((verb) => AGENT_REPLY_SCHEMAS[verb].safeParse(stillRunningReply).success);
  assert.deepEqual([...verbsAnsweringStillRunning].sort(), [...STILL_RUNNING_VERBS].sort());
  const ticketedBodies: Record<string, Record<string, unknown>> = { push: { ticket }, checkout: { repo: 'owner/repo', ticket }, packs: { command: 'add', url: 'https://example.com/packs.git', ticket } };
  for (const verb of STILL_RUNNING_VERBS) assert.equal(parseAgentVerb(verb, ticketedBodies[verb] ?? { ticket }).ok, true, `${verb} takes its ticket back`);
});

test('the board answers a session presenting its own agent token', async () => {
  const { base, token } = enabledBackend();
  const response = await post(base, 'sessions', {}, token);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  const row = body.sessions.find((entry: { id: string }) => entry.id === SESSION_ID);
  assert.ok(row, 'the calling session is on its own board');
  assert.deepEqual(Object.keys(row).sort(), ['agent', 'ephemeral', 'id', 'name', 'state']);
});

test('a missing, wrong or hook token is refused with the unknown-session answer', async () => {
  const { base, backend } = enabledBackend();
  const hookToken = backend.getSession(SESSION_ID)?._hooks.token();
  assert.ok(hookToken);
  for (const token of [null, 'not-the-token', hookToken]) {
    const response = await post(base, 'sessions', {}, token);
    assert.equal(response.status, 404, String(token));
    assert.deepEqual(await response.json(), { ok: false, error: REFUSAL_REASON });
  }
});

test('an unknown session id is refused identically', async () => {
  const { base, token } = enabledBackend();
  const response = await fetch(`${base}/agent/no-such-session/board`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}',
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: REFUSAL_REASON });
});

test('an unknown verb is refused identically, so the surface cannot be probed', async () => {
  const { base, token } = enabledBackend();
  const response = await post(base, 'kill', {}, token);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: REFUSAL_REASON });
});

test('an oversize body is aborted and the server survives', async () => {
  const { base, token } = enabledBackend();
  await post(base, 'attention', `{"note":"${'x'.repeat(70 * 1024)}"}`, token)
    .then((response) => assert.notEqual(response.status, 200, 'oversize never yields 200'))
    .catch(() => {});
  const after = await post(base, 'sessions', {}, token);
  assert.equal(after.status, 200, 'the server is still routing after the aborted request');
});

test('a malformed request body is refused as a bad request, never as a spawn', async () => {
  const { base, token } = enabledBackend();
  const empty = await post(base, 'attention', {}, token);
  assert.equal(empty.status, 400);
  const overLong = await post(base, 'attention', { note: 'x'.repeat(501) }, token);
  assert.equal(overLong.status, 400);
  const extra = await post(base, 'spawn', { prompt: 'go', cwd: '/etc' }, token);
  assert.equal(extra.status, 400);
  const flagShaped = await post(base, 'spawn', { prompt: '--dangerously-skip-permissions' }, token);
  assert.equal(flagShaped.status, 400);
});

test('a parent sending to its spawned child over HTTP leaves one agent-message record naming the child in the parent trace, without the text', async () => {
  const { base, token, backend } = enabledBackend();
  const parent = backend.getSession(SESSION_ID);
  assert.ok(parent);
  parent.emit('conversation-records', { records: [{ ts: Date.now(), uuid: 'agent-message-prompt', parentUuid: null, vendorSessionId: 'agent-message-vendor', kind: 'prompt', text: 'hand the slice to a child' }] });
  const spawned = await post(base, 'spawn', { prompt: 'build the slice', agent: STAND_IN_AGENT_ID }, token);
  assert.equal(spawned.status, 200);
  const { sessionId: childId } = await spawned.json() as { sessionId: string };
  try {
    const sent = await post(base, 'send', { words: [childId, 'rebase', 'first'] }, token);
    assert.equal(sent.status, 200);
    const tracePath = path.join(glimmervoidStatePath('traces'), `${SESSION_ID}.jsonl`);
    const agentMessagesInTrace = () => readTraceRecords(tracePath).filter((record) => record.kind === 'agent-message');
    await waitFor(() => agentMessagesInTrace().length > 0, 'the parent trace gained the agent-message record', 10_000);
    const agentMessages = agentMessagesInTrace();
    assert.deepEqual(agentMessages.map(({ ts: _ts, ...record }) => record), [{
      uuid: null, parentUuid: null, vendorSessionId: 'agent-message-vendor', kind: 'agent-message', toSessionId: childId, direction: 'toChild',
    }]);
  } finally {
    backend.getSession(childId)?.destroy();
  }
});

test('attention raises the normal waiting notification path with an agent prompt kind', async () => {
  const { base, token, backend } = enabledBackend();
  const session = backend.getSession(SESSION_ID);
  assert.ok(session);
  session.transition('user_start');
  session.transition('spawn_success', { spawnCwdExists: true });
  session.transition('first_output');
  assert.equal(session.state, 'IDLE');
  const attentionCalls: string[] = [];
  session.on('needs-attention', ({ name }: { name: string }) => { attentionCalls.push(name); });
  const response = await post(base, 'attention', { note: 'the operator must choose a base branch' }, token);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, pending: false });
  assert.equal(session.state, 'WAITING');
  assert.equal(session.toSnapshot().pendingPromptKind, 'agent');
  assert.deepEqual(attentionCalls, ['agent api'], 'the normal needs-attention notification fired once');
});

interface WiringFixtureOptions {
  parentSkipsPermissions?: boolean;
  spawnFails?: boolean;
  makeSessionThrowsFirst?: boolean;
  laneSessions?: Session[];
  holdSpawnGate?: boolean;
  headroomBytes?: number;
  holdFirstHeadroomRead?: boolean;
  clock?: ManualClock;
  childGitWorkspace?: SessionOptions['gitWorkspace'];
  teamReviewStatus?: TeamReviewStatus;
  arena?: Pick<AgentApiWiringOptions, 'races' | 'startRace'>;
  wargames?: Pick<AgentApiWiringOptions, 'wargames' | 'startWargames'>;
  reviewComments?: AgentApiWiringOptions['reviewComments'];
  parentIsStudioMain?: boolean;
  budgetHoldReason?: () => string | null;
  agentAccounts?: AgentAccount[];
  agentAccountDefaults?: Record<string, string>;
  agentLocalAccountLabels?: Record<string, string>;
  parentAccountId?: string;
}

interface ManualClock {
  now: () => number;
  setTimeoutFn: SetTimeoutFn;
  clearTimeoutFn: ClearTimeoutFn;
}

function settleDeliveriesOnClock(session: Session, clock: ManualClock, onPaste: (text: string) => void): void {
  session.deliver = (text, { submit, onSettled }) => {
    onPaste(text);
    let hasOperatorTyped = false;
    const noteOperatorTyping = () => { hasOperatorTyped = true; };
    session.once('operator-input', noteOperatorTyping);
    clock.setTimeoutFn(() => {
      session.off('operator-input', noteOperatorTyping);
      if (!submit || hasOperatorTyped) {
        onSettled?.(submit ? 'withheld' : 'pasted');
        return;
      }
      session.write('\r');
      onSettled?.('submitted');
    }, SUBMIT_DELAY_MS);
    return { ok: true, kind: 'pasted' };
  };
}

function manualClock() {
  let nowMs = 1_000_000;
  const tasks: { handle: TimerHandle; dueAt: number; run: () => void }[] = [];
  const clock: ManualClock = {
    now: () => nowMs,
    setTimeoutFn: (run, ms) => {
      const handle = setTimeout(() => {}, 0);
      tasks.push({ handle, dueAt: nowMs + ms, run });
      return handle;
    },
    clearTimeoutFn: (handle) => {
      const index = tasks.findIndex((task) => task.handle === handle);
      if (index >= 0) tasks.splice(index, 1);
    },
  };
  const advanceBy = (ms: number) => {
    nowMs += ms;
    for (const task of tasks.filter(({ dueAt }) => dueAt <= nowMs)) {
      tasks.splice(tasks.indexOf(task), 1);
      task.run();
    }
  };
  return { clock, advanceBy };
}

function wiringFixture({
  parentSkipsPermissions = true, spawnFails = false, makeSessionThrowsFirst = false, laneSessions = [],
  holdSpawnGate = false, headroomBytes = 64 * 1024 * 1024 * 1024, holdFirstHeadroomRead = false,
  clock, childGitWorkspace, teamReviewStatus, arena, wargames, reviewComments, parentIsStudioMain = false, budgetHoldReason = () => null,
  agentAccounts = [], agentAccountDefaults = {}, agentLocalAccountLabels, parentAccountId,
}: WiringFixtureOptions = {}) {
  const config: GlimmervoidConfig = { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [], agentAccounts, agentAccountDefaults, ...(agentLocalAccountLabels ? { agentLocalAccountLabels } : {}) };
  const parentAccount = agentAccounts.find((account) => account.id === parentAccountId);
  const agentSessions = new Map<string, Session>();
  const parent = new Session({
    id: 'parent',
    name: 'parent',
    path: process.cwd(),
    dangerouslySkipPermissions: parentSkipsPermissions,
    isStudioMain: parentIsStudioMain,
    ptySpawn: () => fakePty(),
    ...(parentAccount ? { resolveAccountHome: () => ({ kind: 'account' as const, account: parentAccount }) } : {}),
  });
  const created: Session[] = [];
  const childProjects: ProjectEntry[] = [];
  const wired: Session[] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const heldGateTasks: (() => void)[] = [];
  const heldHeadroomReads: (() => void)[] = [];
  let headroomReadCount = 0;
  const memoryAdmission = createMemoryAdmission({
    readHeadroom: () => {
      headroomReadCount += 1;
      const reading = { ok: true as const, headroomBytes };
      if (!holdFirstHeadroomRead || headroomReadCount > 1) return Promise.resolve(reading);
      return new Promise((resolve) => { heldHeadroomReads.push(() => resolve(reading)); });
    },
    reserveBytesFor: (kind) => memoryReserveBytes(config, kind),
    warn: () => {},
  });
  let makeSessionCalls = 0;
  const makeSession = (project: ProjectEntry, _config: GlimmervoidConfig, overrides: Partial<SessionOptions> = {}) => {
    makeSessionCalls += 1;
    if (makeSessionThrowsFirst && makeSessionCalls === 1) throw new Error('the factory refused this child');
    childProjects.push(project);
    const child = new Session({
      id: project.id,
      name: project.name,
      path: project.path,
      dangerouslySkipPermissions: project.dangerouslySkipPermissions !== false,
      ptySpawn: () => {
        if (spawnFails) throw new Error('no terminal today');
        return fakePty();
      },
      spawnCommand: { path: process.execPath, kind: 'exe' },
      ...(childGitWorkspace ? { gitWorkspace: childGitWorkspace } : {}),
      ...overrides,
    });
    created.push(child);
    return child;
  };
  let registeredParent: Session | null = parent;
  const registerParent = (session: Session | null) => { registeredParent = session; };
  const wiring = createAgentApiWiring({
    config,
    agentSessions,
    listAllSessions: () => [...(registeredParent ? [registeredParent] : []), ...laneSessions, ...agentSessions.values()],
    listBoardSessions: () => [parent, ...agentSessions.values()],
    makeSession,
    wireSessionEvents: (session: Session) => { wired.push(session); },
    closeSessionDataClients: () => {},
    broadcastControl: (message) => { broadcasts.push(message); },
    spawnGate: holdSpawnGate
      ? { run: (task: () => unknown) => new Promise<unknown>((resolve) => { heldGateTasks.push(() => { resolve(task()); }); }) }
      : createSpawnGate({ memoryAdmission }),
    sessionDocs: createSessionDocsWiring({ broadcastControl: (message) => { broadcasts.push(message); } }),
    memoryAdmission,
    fileClaims: createFileClaims({ findLiveSession: (sessionId) => [parent, ...agentSessions.values()].find((session) => session.id === sessionId) ?? null }),
    ...(teamReviewStatus ? {
      operatorState: {
        requestReview: async () => ({ ok: false as const, error: 'not in this fixture' }),
        teamReviewStatus: () => teamReviewStatus,
        myPrsStatus: () => null,
        readSettings: () => ({ ok: false as const, error: 'not in this fixture' }),
        readPacks: async () => ({ text: 'not in this fixture', hasProblem: true }),
        previewPackPage: async () => ({ ok: false as const, error: 'not in this fixture' }),
      },
    } : {}),
    ...arena,
    ...wargames,
    reviewComments,
    budgetHoldReason,
    logger: { warn: () => {} },
    ...clock,
  });
  const releaseSpawnGate = () => {
    for (const admit of heldGateTasks.splice(0)) admit();
  };
  const untilSpawnGateHolds = async () => {
    while (heldGateTasks.length === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  const releaseHeadroomRead = () => {
    for (const settle of heldHeadroomReads.splice(0)) settle();
  };
  const untilHeadroomReadHolds = async () => {
    while (heldHeadroomReads.length === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  const spawn = (session: Session, request: Record<string, unknown>) => wiring.handle(session, 'spawn', request);
  const destroyAll = () => {
    for (const session of created) session.destroy();
    parent.destroy();
  };
  return {
    wiring, config, spawn, parent, agentSessions, created, childProjects, wired, broadcasts, releaseSpawnGate, untilSpawnGateHolds, releaseHeadroomRead, untilHeadroomReadHolds, destroyAll,
    registerParent,
  };
}



test('a valid spawn creates exactly one sibling that may not spawn again', async () => {
  const fixture = wiringFixture();
  try {
    const reply = await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(fixture.agentSessions.size, 1);
    assert.equal(fixture.created.length, 1);
    const child = fixture.created[0];
    assert.equal(child.ephemeral, true);
    assert.equal(child.agentSpawnBudget().depth, 1);
    assert.deepEqual(fixture.parent.agentSpawnBudget(), {
      liveChildren: 1, lifetimeSpawns: 1, inFlight: 0, depth: 0,
    });
    const grandchild = await fixture.spawn(child, { prompt: 'go deeper' });
    assert.equal(grandchild.status, 403);
  } finally {
    fixture.destroyAll();
  }
});

test('the Studio Orchestrator starts no agent child: its spawn needs a repo and a box, and a session outside Studio may name neither', async () => {
  const fixture = wiringFixture({ parentIsStudioMain: true });
  const focusFixture = wiringFixture();
  try {
    const unplaced = await fixture.spawn(fixture.parent, { prompt: 'fix the api' });
    assert.equal(unplaced.status, 400);
    const placed = await fixture.spawn(fixture.parent, { prompt: 'fix the api', repo: 'api', about: 'server' });
    assert.equal(placed.status, 503, 'with no branch wiring the placed spawn is refused, never run as an agent child');
    assert.equal(fixture.created.length, 0);
    const fromFocus = await focusFixture.spawn(focusFixture.parent, { prompt: 'fix the api', repo: 'api', about: 'server' });
    assert.equal(fromFocus.status, 400);
    assert.equal(focusFixture.created.length, 0);
  } finally {
    fixture.destroyAll();
    focusFixture.destroyAll();
  }
});

test('a spawned child runs on its parent\'s account unless spawn names another by label, the local login row included, and a label no account carries is refused with the choices', async () => {
  const workAccount: AgentAccount = { id: 'claude-work', agent: 'claude-code', label: 'Work', folder: '/accounts/claude-work' };
  const homeAccount: AgentAccount = { id: 'claude-home', agent: 'claude-code', label: 'Home', folder: '/accounts/claude-home' };
  const codexAccount: AgentAccount = { id: 'codex-team', agent: 'codex', label: 'Team', folder: '/accounts/codex-team' };
  const fixture = wiringFixture({ agentAccounts: [workAccount, homeAccount, codexAccount], agentAccountDefaults: { codex: 'codex-team' }, parentAccountId: 'claude-work' });
  try {
    assert.equal(fixture.parent.agentId, 'claude-code');
    assert.equal((await fixture.spawn(fixture.parent, { prompt: 'follow me' })).status, 200);
    assert.equal(fixture.childProjects[0].accountId, 'claude-work');
    const unknownLabel = await fixture.spawn(fixture.parent, { prompt: 'nowhere', account: 'Team' });
    assert.equal(unknownLabel.status, 400);
    assert.match(String(unknownLabel.body.error), /"Work", "Home", "Local login", or machine/);
    assert.equal(fixture.childProjects.length, 1);
    assert.equal((await fixture.spawn(fixture.parent, { prompt: 'other account', account: ' home ' })).status, 200);
    assert.equal(fixture.childProjects[1].accountId, 'claude-home');
    assert.equal((await fixture.spawn(fixture.parent, { prompt: 'machine login', account: 'Machine' })).status, 200);
    assert.equal(fixture.childProjects[2].accountId, undefined);
  } finally {
    fixture.destroyAll();
  }
  const renamedLocalFixture = wiringFixture({ agentAccounts: [workAccount, homeAccount], agentLocalAccountLabels: { 'claude-code': 'Home', codex: 'Laptop' }, parentAccountId: 'claude-work' });
  try {
    const clash = await renamedLocalFixture.spawn(renamedLocalFixture.parent, { prompt: 'which home', account: 'home' });
    assert.equal(clash.status, 400);
    assert.match(String(clash.body.error), /names both the local login row and a claude-code account labelled so: rename one of them in Settings > Accounts, or pass machine/);
    const unknownAfterRename = await renamedLocalFixture.spawn(renamedLocalFixture.parent, { prompt: 'nowhere', account: 'Local login' });
    assert.match(String(unknownAfterRename.body.error), /"Work", "Home", "Home", or machine/);
    assert.equal((await renamedLocalFixture.spawn(renamedLocalFixture.parent, { prompt: 'codex local row', agent: 'codex', account: 'laptop' })).status, 200);
    assert.equal(renamedLocalFixture.childProjects[0].accountId, undefined);
    assert.equal(renamedLocalFixture.childProjects.length, 1);
  } finally {
    renamedLocalFixture.destroyAll();
  }
  const otherAgentFixture = wiringFixture({ agentAccounts: [workAccount, codexAccount], agentAccountDefaults: { codex: 'codex-team' }, parentAccountId: 'claude-work' });
  const studioFixture = wiringFixture({ agentAccounts: [workAccount], parentIsStudioMain: true });
  try {
    assert.equal((await otherAgentFixture.spawn(otherAgentFixture.parent, { prompt: 'codex child', agent: 'codex' })).status, 200);
    assert.equal(otherAgentFixture.childProjects[0].accountId, 'codex-team');
    assert.equal((await otherAgentFixture.spawn(otherAgentFixture.parent, { prompt: 'local row by its shown label', account: ' local LOGIN ' })).status, 200);
    assert.equal(otherAgentFixture.childProjects[1].accountId, undefined);
    const fromStudio = await studioFixture.spawn(studioFixture.parent, { prompt: 'fix the api', repo: 'api', about: 'server', account: 'Work' });
    assert.equal(fromStudio.status, 400);
    assert.match(String(fromStudio.body.error), /account/);
  } finally {
    otherAgentFixture.destroyAll();
    studioFixture.destroyAll();
  }
});

test('a spawn naming a model and effort launches the child on them, and a command-line-unsafe model is refused', async () => {
  const fixture = wiringFixture();
  try {
    const reply = await fixture.spawn(fixture.parent, { prompt: 'plan the change', agent: 'claude-code', model: 'opus', effort: 'high' });
    assert.equal(reply.status, 200);
    assert.deepEqual(fixture.childProjects[0].agentSetup, { agent: 'claude-code', model: 'opus', options: [{ id: 'effort', value: 'high' }], instructions: '' });
    assert.ok(launchArgsFor('claude-code', fixture.childProjects[0].agentSetup ?? null).includes('opus'));
    const unsafe = await fixture.spawn(fixture.parent, { prompt: 'x', model: 'opus --dangerously-skip-permissions' });
    assert.equal(unsafe.status, 400);
    assert.equal(fixture.childProjects.length, 1);
  } finally {
    fixture.destroyAll();
  }
});

test('push lands only an operator session or its spawned child, and a refusal tells the agent why', async () => {
  const fixture = wiringFixture();
  const laneSession = new Session({ id: 'review-lane-12345678', name: 'review lane', path: fixture.parent.path, ephemeral: true });
  try {
    const withoutWorktree = await fixture.wiring.handle(fixture.parent, 'push', {});
    assert.equal(withoutWorktree.status, 409);
    assert.deepEqual([withoutWorktree.body.ok, withoutWorktree.body.reason], [false, 'no-worktree']);
    assert.match(String(withoutWorktree.body.error), /no worktree of its own/);
    const fromLane = await fixture.wiring.handle(laneSession, 'push', {});
    assert.deepEqual([fromLane.status, fromLane.body.reason], [409, 'not-operator-session']);
    assert.deepEqual(describePushLanding({ merged: true, base: 'main', pushed: true }), { status: 200, body: { ok: true, landedOn: 'main', pushed: true } });
    assert.deepEqual(describePushLanding({ merged: true, base: 'main', pushed: false, warning: 'Merged into main, but origin refused the push (fatal: could not read Username), so origin/main does not have it yet.' }).body, { ok: true, landedOn: 'main', pushed: false, note: 'landed locally and nothing was pushed: Merged into main, but origin refused the push (fatal: could not read Username), so origin/main does not have it yet.' });
  } finally {
    laneSession.destroy();
    fixture.destroyAll();
  }
});

test('a spawn naming an unknown agent is refused rather than silently handed the default adapter', async () => {
  const fixture = wiringFixture();
  try {
    const reply = await fixture.spawn(fixture.parent, { prompt: 'review the diff', agent: 'opencode-typo' });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.ok, false);
    assert.match(String(reply.body.error), /unknown agent opencode-typo/);
    assert.equal(fixture.created.length, 0, 'no child process was started');
    assert.equal(fixture.agentSessions.size, 0);
    assert.deepEqual(fixture.parent.agentSpawnBudget(), {
      liveChildren: 0, lifetimeSpawns: 0, inFlight: 0, depth: 0,
    });
  } finally {
    fixture.destroyAll();
  }
});

test('a spawn while memory headroom, less what recent starts hold, is under the session reserve is refused at once with the low-memory reason', async () => {
  const lowFixture = wiringFixture({ headroomBytes: 100 * 1024 * 1024 });
  const roomForOneFixture = wiringFixture({ headroomBytes: 1000 * 1024 * 1024 });
  try {
    const reply = await lowFixture.spawn(lowFixture.parent, { prompt: 'review the diff' });
    assert.equal(reply.status, 503);
    assert.match(String(reply.body.error), /memory is low: 100 MB free, and a new session needs 600 MB/);
    assert.equal(lowFixture.created.length, 0, 'no child process was started');
    assert.deepEqual(lowFixture.parent.agentSpawnBudget(), { liveChildren: 0, lifetimeSpawns: 0, inFlight: 0, depth: 0 });

    const admitted = await roomForOneFixture.spawn(roomForOneFixture.parent, { prompt: 'review the diff' });
    assert.equal(admitted.status, 200);
    const refused = await roomForOneFixture.spawn(roomForOneFixture.parent, { prompt: 'review the tests' });
    assert.equal(refused.status, 503);
    assert.match(String(refused.body.error), /memory is low: 1000 MB free \(600 MB held for recent starts\), and a new session needs 600 MB/);
    assert.equal(roomForOneFixture.created.length, 1, 'the refused spawn started no child process');
  } finally {
    lowFixture.destroyAll();
    roomForOneFixture.destroyAll();
  }
});

test('a child runs through the same session event wiring the operator sessions get', async () => {
  const fixture = wiringFixture();
  try {
    await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    assert.deepEqual(fixture.wired.map((session) => session.id), [fixture.created[0].id]);
  } finally {
    fixture.destroyAll();
  }
});

test('a parent that does not skip permissions never hands the child a skip', async () => {
  const fixture = wiringFixture({ parentSkipsPermissions: false });
  try {
    await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    assert.equal(fixture.childProjects[0].dangerouslySkipPermissions, false);
    assert.equal(fixture.created[0].dangerouslySkipPermissions, false);
  } finally {
    fixture.destroyAll();
  }
});

test('a child the factory refuses frees the slot so the next spawn is admitted', async () => {
  const fixture = wiringFixture({ makeSessionThrowsFirst: true });
  try {
    const refused = await fixture.spawn(fixture.parent, { prompt: 'the factory says no' });
    assert.equal(refused.status, 500);
    assert.deepEqual(fixture.parent.agentSpawnBudget(), {
      liveChildren: 0, lifetimeSpawns: 1, inFlight: 0, depth: 0,
    });
    const admitted = await fixture.spawn(fixture.parent, { prompt: 'the next one works' });
    assert.equal(admitted.status, 200, 'the parent is not locked out by the failed spawn');
  } finally {
    fixture.destroyAll();
  }
});

test('a spawned child reaches the dashboard as one session-added card naming its owner', async () => {
  const fixture = wiringFixture();
  try {
    const reply = await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    const added = fixture.broadcasts.filter((message) => message.type === 'session-added');
    assert.equal(added.length, 1, 'the child card is announced exactly once');
    const { stateSince, ...card } = added[0];
    assert.equal(typeof stateSince, 'number');
    assert.deepEqual(card, {
      type: 'session-added',
      taskTitle: 'review the diff',
      taskTitleIsCustom: false,
      id: reply.body.sessionId,
      session: reply.body.name,
      path: fixture.parent.path,
      workingDirectory: fixture.parent.path,
      agent: fixture.parent.agentId,
      agentDrawsAlternateScreen: true,
      state: STATES.DORMANT,
      skipPerms: true,
      saneYolo: false,
      worktree: fixture.parent.isWorktree,
      resumeSessionId: null,
      parent: { sessionId: 'parent', box: null },
      attentionOwner: 'parent',
      ephemeral: true,
    });
    assert.deepEqual(fixture.created[0].toSnapshot().parent, { sessionId: 'parent', box: null }, 'a reconnecting dashboard learns the owner from the snapshot too');
    assert.equal(fixture.created[0].toSnapshot().attentionOwner, 'parent', 'a reconnecting dashboard learns the parent attends the child');
  } finally {
    fixture.destroyAll();
  }
});

test('the child card is withheld until the spawn gate admits the start', async () => {
  const fixture = wiringFixture({ holdSpawnGate: true });
  try {
    const pending = fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    await fixture.untilSpawnGateHolds();
    assert.equal(
      fixture.broadcasts.filter((message) => message.type === 'session-added').length,
      0,
      'a queued spawn leaves no dormant card on the dashboard',
    );
    fixture.releaseSpawnGate();
    const reply = await pending;
    assert.equal(reply.status, 200);
    const added = fixture.broadcasts.filter((message) => message.type === 'session-added');
    assert.equal(added.length, 1);
    assert.equal(added[0].id, reply.body.sessionId);
  } finally {
    fixture.destroyAll();
  }
});

test('a spawn the gate holds past 30 s is refused with why it could not start, starts no child and frees its slot', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fixture = wiringFixture({ holdSpawnGate: true });
  try {
    const pending = fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    await fixture.untilSpawnGateHolds();
    t.mock.timers.tick(30_000);
    fixture.releaseSpawnGate();
    const reply = await pending;
    assert.equal(reply.status, 503);
    assert.match(String(reply.body.error), /could not start within 30 s: other sessions are still starting/);
    assert.equal(fixture.broadcasts.filter((message) => message.type === 'session-added').length, 0);
    assert.equal(fixture.created[0].hasLivePty, false);
    assert.deepEqual(fixture.parent.agentSpawnBudget(), { liveChildren: 0, lifetimeSpawns: 1, inFlight: 0, depth: 0 });
  } finally {
    fixture.destroyAll();
  }
});

test('a child destroyed while the gate holds it is never carded and is still cleared from the dashboard', async () => {
  const fixture = wiringFixture({ holdSpawnGate: true });
  try {
    const pending = fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    await fixture.untilSpawnGateHolds();
    const queuedChildId = fixture.created[0].id;
    fixture.created[0].destroy();
    fixture.releaseSpawnGate();
    const reply = await pending;
    assert.equal(reply.status, 500, 'the caller is told the child never came up');
    assert.equal(
      fixture.broadcasts.filter((message) => message.type === 'session-added').length,
      0,
      'no card is announced for a child that is already gone',
    );
    assert.deepEqual(
      fixture.broadcasts.filter((message) => message.type === 'session-removed').map((message) => message.id),
      [queuedChildId],
      'the queued child is cleared once, so a snapshot that listed it does not keep a stale card',
    );
    assert.equal(fixture.agentSessions.size, 0, 'the destroyed child left the live map');
    assert.equal(fixture.parent.agentSpawnBudget().liveChildren, 0, 'the slot was released exactly once');
  } finally {
    fixture.destroyAll();
  }
});

test('a parent destroyed while its spawn reads memory headroom never gets an orphaned child', async () => {
  const fixture = wiringFixture({ holdFirstHeadroomRead: true });
  try {
    const pending = fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    await fixture.untilHeadroomReadHolds();
    fixture.parent.destroy();
    fixture.releaseHeadroomRead();
    const reply = await pending;
    assert.equal(reply.status, 409);
    assert.deepEqual([fixture.created.length, fixture.agentSessions.size], [0, 0], 'no child session was ever made');
  } finally {
    fixture.destroyAll();
  }
});

test('the shared session card projection carries exactly the session-added payload fields', () => {
  const source = {
    path: '/repo',
    state: STATES.DORMANT,
    agentId: 'codex',
    agentDrawsAlternateScreen: true,
    stateSince: 1700000000000,
    dangerouslySkipPermissions: true,
    isWorktree: false,
    resumeSessionId: null,
    ephemeral: true,
  };
  const ephemeralCard = projectSessionCard(source, { id: 'child-id', name: 'child name' });
  assert.deepEqual(ephemeralCard, {
    id: 'child-id',
    session: 'child name',
    taskTitle: null,
    taskTitleIsCustom: false,
    path: '/repo',
    agent: 'codex',
    agentDrawsAlternateScreen: true,
    state: STATES.DORMANT,
    stateSince: 1700000000000,
    skipPerms: true,
    saneYolo: false,
    worktree: false,
    resumeSessionId: null,
    ephemeral: true,
  });
  assert.equal(SessionCardFields.safeParse(ephemeralCard).success, true, 'the card satisfies the wire contract');
  const operatorCard = projectSessionCard({ ...source, ephemeral: false }, { id: 'operator-id', name: 'operator name' });
  assert.equal(operatorCard.ephemeral, false, 'an operator card carries the flag its own session owns');
  const flaglessCard = projectSessionCard({ ...source, ephemeral: undefined }, { id: 'plain-id', name: 'plain name' });
  assert.equal('ephemeral' in flaglessCard, false, 'a source without the flag leaves it off the wire');
  const pickedModelCard = projectSessionCard({ ...source, agentSetup: { agent: 'codex', model: 'gpt-5', options: [], instructions: 'Keep diffs small' } }, { id: 'picked-id', name: 'picked name' });
  assert.deepEqual(pickedModelCard.modelSelection, { agent: 'codex', model: 'gpt-5', options: [] }, 'a session started on a picked model tells Chat which one, without its instructions');
});

test('limits tells a session which commands answer', async () => {
  const fixture = wiringFixture();
  const ephemeralLane = new Session({ id: 'review-lane', name: 'review', path: process.cwd(), ephemeral: true, ptySpawn: () => fakePty() });
  const contestant = new Session({ id: 'contestant', name: 'race c1', path: process.cwd(), ptySpawn: () => fakePty() });
  fixture.config.projects.push({ id: 'contestant', name: 'race c1', path: process.cwd(), raceId: 'race-1' });
  const limitsOf = async (session: Session) => {
    const reply = await fixture.wiring.handle(session, 'limits', {});
    assert.equal(reply.status, 200);
    return AgentLimitsReply.parse(reply.body);
  };
  try {
    const operatorLimits = await limitsOf(fixture.parent);
    assert.deepEqual(operatorLimits.commands, [
      { name: 'push', answers: false, reason: 'this session has no worktree of its own, so there is nothing of its own to land' },
      ...['spawn', 'send', 'read', 'close', 'attention', 'sessions', 'edit', 'review', 'reviews', 'prs', 'link-pr', 'settings', 'why', 'whiteboard', 'checkout', 'packs', 'need', 'secrets', 'arena', 'wargames', 'comments', 'wake', 'memory', 'claim', 'preview', 'display', 'done', 'check'].map((name) => ({ name, answers: true })),
      { name: 'codemap', answers: false, reason: 'the code map belongs to Studio, and this session is not a Studio session' },
      { name: 'show', answers: true },
    ]);
    const laneLimits = await limitsOf(ephemeralLane);
    assert.deepEqual(laneLimits.commands.map(({ name, answers }) => [name, answers]), [
      ['push', false], ['spawn', false], ['send', false], ['read', false], ['close', false], ['attention', false], ['sessions', true], ['edit', false],
      ['review', false], ['reviews', false], ['prs', false], ['link-pr', false], ['settings', false], ['why', true], ['whiteboard', false], ['checkout', false], ['packs', false], ['need', false], ['secrets', false], ['arena', false], ['wargames', false], ['comments', false], ['wake', false], ['memory', false], ['claim', false], ['preview', false], ['display', false], ['done', false], ['check', false], ['codemap', false], ['show', false],
    ]);
    const refusedCalls: [Session, AgentLimitsReply, string, Record<string, unknown>][] = [
      [fixture.parent, operatorLimits, 'push', {}],
      [ephemeralLane, laneLimits, 'push', {}],
      [ephemeralLane, laneLimits, 'spawn', { prompt: 'help me' }],
      [ephemeralLane, laneLimits, 'send', { words: ['hello'] }],
      [ephemeralLane, laneLimits, 'read', {}],
      [ephemeralLane, laneLimits, 'close', { child: 'anyone' }],
      [ephemeralLane, laneLimits, 'attention', { note: 'look' }],
      [ephemeralLane, laneLimits, 'edit', { path: 'notes.md' }],
      [ephemeralLane, laneLimits, 'review', { pr: 'acme/app#12' }],
      [ephemeralLane, laneLimits, 'reviews', {}],
      [ephemeralLane, laneLimits, 'link-pr', { pr: 'acme/app#12' }],
      [ephemeralLane, laneLimits, 'settings', { command: 'list' }],
      [ephemeralLane, laneLimits, 'checkout', { repo: 'dotfiles' }],
      [ephemeralLane, laneLimits, 'arena', { sub: 'races' }],
      [ephemeralLane, laneLimits, 'wargames', { sub: 'matches' }],
      [ephemeralLane, laneLimits, 'comments', { command: 'list' }],
      [contestant, await limitsOf(contestant), 'arena', { sub: 'diff', race: 'race-1', contestant: 'c2' }],
      [contestant, await limitsOf(contestant), 'wargames', { sub: 'matches' }],
    ];
    await fixture.spawn(contestant, { prompt: 'read the other diffs' });
    const contestantChild = fixture.created.at(-1);
    assert.ok(contestantChild);
    refusedCalls.push([contestantChild, await limitsOf(contestantChild), 'arena', { sub: 'judge', race: 'race-1' }]);
    for (const [session, limits, command, payload] of refusedCalls) {
      const refusal = await fixture.wiring.handle(session, command, payload);
      assert.equal(refusal.body.error, limits.commands.find(({ name }) => name === command)?.reason, `${command} is refused for the reason limits gave`);
    }
  } finally {
    ephemeralLane.destroy();
    contestant.destroy();
    fixture.destroyAll();
  }
});

test('an agent lists, answers and resolves the review comments the operator sent it, and a resolved comment takes no reply', async () => {
  const reviewsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-reviews-'));
  const pastedTexts: string[] = [];
  const reviews = createReviewWiring({
    reviewsRoot,
    broadcastControl: () => {},
    findSession: (sessionId) => (sessionId === 'parent' ? { noteOperatorDraft: () => {}, deliver: (text) => { pastedTexts.push(text); return { ok: true, kind: 'pasted' }; } } : null),
  });
  const fixture = wiringFixture({ reviewComments: reviews });
  try {
    assert.deepEqual(await reviews.sendComment('parent', { path: 'a.ts', side: 'new', line: 3, lineText: 'const a = 1;', text: 'Name this after what it holds' }), { ok: true });
    const listed = await fixture.wiring.handle(fixture.parent, 'comments', { command: 'list' });
    assert.equal(listed.status, 200);
    const listedBody = AGENT_REPLY_SCHEMAS.comments.parse(listed.body);
    const [comment] = 'comments' in listedBody ? listedBody.comments : [];
    assert.deepEqual(comment && { ...comment, id: 'id' }, { id: 'id', path: 'a.ts', line: 3, side: 'new', text: 'Name this after what it holds' });
    assert.ok(pastedTexts[0]?.includes(comment.id), 'the pasted comment names the id the agent answers with');
    assert.deepEqual((await fixture.wiring.handle(fixture.parent, 'comments', { command: 'reply', commentId: comment.id, text: 'Renamed it to totalCards' })).body, { ok: true });
    assert.deepEqual((await fixture.wiring.handle(fixture.parent, 'comments', { command: 'resolve', commentId: comment.id })).body, { ok: true });
    assert.deepEqual((await fixture.wiring.handle(fixture.parent, 'comments', { command: 'list' })).body, { ok: true, comments: [] });
    const stored = await reviews.read('parent');
    assert.deepEqual(stored?.comments.map(({ status, resolvedBy, replies }) => [status, resolvedBy, replies.map(({ text }) => text)]), [['resolved', 'agent', ['Renamed it to totalCards']]]);
    const lateReply = await fixture.wiring.handle(fixture.parent, 'comments', { command: 'reply', commentId: comment.id, text: 'one more thing' });
    assert.equal(lateReply.body.ok, false);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'comments', { command: 'reply', commentId: comment.id })).body.ok, false, 'a reply needs its text');
  } finally {
    fixture.destroyAll();
    fs.rmSync(reviewsRoot, { recursive: true, force: true });
  }
});

test('arena start races in the caller\'s project with the caller\'s permissions, one race with open contestants and no winner at a time, refusing what the Arena tab refuses, an agent check, clean home or command-line-unsafe model, and any spawned child', async () => {
  const startedSpecs: RaceSpec[] = [];
  const contestantPermissions: [boolean | undefined, boolean | undefined][] = [];
  const loadedRaces: RaceRecord[] = [];
  const launcher = createRaceLauncher({
    races: {
      start: async (spec, launch) => {
        startedSpecs.push(spec);
        for (const contestant of spec.contestants) launch(contestant, { raceId: 'race-7', startSha: 'a'.repeat(40) });
        loadedRaces.push(RaceRecord.parse({ id: 'race-7', spec, startSha: 'a'.repeat(40), baseBranch: 'main', createdAt: 0, sessionIdByContestant: { c1: 'parent' } }));
        return { ok: true, raceId: 'race-7', error: null };
      },
    },
    sessions: new Map(),
    config: { ...DEFAULT_CONFIG, skipPermissionsByDefault: true, projects: [] },
    createProjectSession: ({ dangerouslySkipPermissions, saneYolo }) => {
      contestantPermissions.push([dangerouslySkipPermissions, saneYolo]);
      return { ok: false, error: 'not in this fixture' };
    },
    isExistingDirectory: (folderPath) => {
      try {
        return fs.statSync(folderPath).isDirectory();
      } catch {
        return false;
      }
    },
    missingFolderError: (folderPath) => `Folder not found: ${folderPath}`,
  });
  const races = { status: () => ({ type: 'race-status' as const, races: loadedRaces }), judge: async () => ({ ok: true as const }), contestantDiffText: async () => ({ ok: true as const, diff: '' }) };
  const fixture = wiringFixture({ parentSkipsPermissions: false, arena: { races, startRace: launcher.start } });
  const setup = (agent: string) => ({ agent, model: null, options: [], instructions: '' });
  const spec = { title: 'fix it', prompt: 'fix the bug', repoPath: '/elsewhere', contestants: [{ id: 'c1', label: 'one', setup: setup('claude-code') }, { id: 'c2', label: 'two', setup: setup('codex') }] };
  const start = async (session: Session, raceSpec: Record<string, unknown>) => {
    const reply = await fixture.wiring.handle(session, 'arena', { sub: 'start', spec: raceSpec });
    return [reply.status, reply.body.error ?? reply.body];
  };
  try {
    assert.deepEqual(await start(fixture.parent, { ...spec, contestants: [spec.contestants[0], { id: 'c2', label: 'two', setup: setup('shell') }] }), [409, '"shell" cannot race: a contestant must be a coding agent']);
    assert.deepEqual(await start(fixture.parent, { ...spec, check: { program: 'cat', args: ['secret'] } }), [403, "an agent cannot set a race check, because Glimmervoid runs it outside every session's permission prompts; the operator can add one in the Arena tab"]);
    assert.deepEqual(await start(fixture.parent, { ...spec, contestants: [spec.contestants[0], { ...spec.contestants[1], home: 'clean' }] }), [403, "an agent cannot race a contestant in a clean home, because a clean home drops the operator's own denied tools and hooks; the operator can choose one in the Arena tab"]);
    assert.deepEqual(await start(fixture.parent, { ...spec, judge: { setup: { ...setup('codex'), options: [{ id: 'effort', value: 'high&calc.exe' }] } } }), [400, 'an agent cannot race the model or option value "high&calc.exe", because it reaches the agent\'s command line; use letters, digits and . _ : / [ ] -']);
    assert.deepEqual(await start(fixture.parent, spec), [200, { ok: true, raceId: 'race-7', warning: null }]);
    assert.deepEqual(startedSpecs.map(({ version, repoPath, judges, check }) => [version, repoPath, judges, check]), [[1, fixture.parent.path, [], null]]);
    assert.deepEqual(contestantPermissions, [[false, false], [false, false]], 'contestants keep the calling session\'s permissions, not the machine default');
    const stillOpen = [409, 'race race-7 still has contestant sessions open and no winner, and an agent may start a race only when none is unfinished'];
    assert.deepEqual(await start(fixture.parent, spec), stillOpen);
    loadedRaces[0] = { ...loadedRaces[0], phase: 'judged' };
    assert.deepEqual(await start(fixture.parent, spec), stillOpen, 'judging a race does not close its contestants, so it stays unfinished');
    await fixture.spawn(fixture.parent, { prompt: 'start a race' });
    const child = fixture.created.at(-1);
    assert.ok(child);
    assert.equal((await start(child, spec))[0], 403);
    assert.equal(startedSpecs.length, 1, 'a refused start never reaches the race lane');
    loadedRaces[0] = { ...loadedRaces[0], phase: 'running', winnerContestantId: 'c1' };
    assert.equal((await start(fixture.parent, spec))[0], 200, 'a race with a picked winner is finished even while its phase stays running');
  } finally {
    fixture.destroyAll();
  }
});

test('wargames agent verb starts, lists, inspects, aborts, and reads history with caller permissions and safety guards', async () => {
  const startedSpecs: WargamesMatchSpec[] = [];
  const seatPermissions: [boolean | undefined, boolean | undefined][] = [];
  const loadedMatches: WargamesMatchSummary[] = [];
  const abortedReasons: [string, string][] = [];
  const launcher = createWargamesLauncher({
    wargames: {
      seatSessionEnded: () => {},
      startMatch: async (spec, launchSeat) => {
        startedSpecs.push(spec);
        if (launchSeat) {
          for (const seat of spec.seats) {
            await launchSeat('wg-match-1', seat, () => {});
          }
        }
        loadedMatches.push(WargamesMatchSummary.parse({
          matchId: 'wg-match-1',
          rules: 'r5',
          title: spec.title,
          seed: spec.seed,
          createdAtMs: 1_000,
          finishedAtMs: null,
          status: 'seating',
          tick: 0,
          maxTicks: spec.maxTicks,
          phase: 'talk',
          winnerSeatId: null,
          winnerModelDisplay: null,
          eventCount: 2,
          seats: spec.seats.map((seat) => ({
            seatId: seat.seatId,
            label: seat.label,
            modelDisplay: seat.modelDisplay,
            status: 'disconnected',
            villagesHeld: 3,
          })),
        }));
        return { ok: true, matchId: 'wg-match-1', error: null };
      },
    },
    sessions: new Map(),
    config: { ...DEFAULT_CONFIG, skipPermissionsByDefault: true, projects: [] },
    createProjectSession: ({ dangerouslySkipPermissions, saneYolo }) => {
      seatPermissions.push([dangerouslySkipPermissions, saneYolo]);
      return { ok: false, error: 'not in this fixture' };
    },
  });
  const openSeatIds = new Set<string>();
  const seatSession = new Session({ id: 'wg-seat-s1', name: 'Wargames - s1', path: process.cwd(), ptySpawn: () => fakePty() });
  const wargames = {
    statusFrame: () => ({ type: 'wargames-status' as const, matches: loadedMatches }),
    historyFrame: () => ({
      type: 'wargames-history' as const,
      history: { eloByModel: [], matches: loadedMatches },
    }),
    isWargamesSession: (sessionId: string) => openSeatIds.has(sessionId),
    abortMatch: async (matchId: string, reason: string) => {
      const target = loadedMatches.find((candidate) => candidate.matchId === matchId);
      if (!target || target.status === 'aborted' || target.status === 'finished') {
        return { ok: false as const, error: `Match ${matchId} is not active` };
      }
      abortedReasons.push([matchId, reason]);
      target.status = 'aborted';
      return { ok: true as const };
    },
  };
  const fixture = wiringFixture({ parentSkipsPermissions: false, laneSessions: [seatSession], wargames: { wargames, startWargames: launcher.start } });
  const makeSeats = (overrides: Record<number, Partial<{ agent: string; options: { id: string; value: string }[] }>> = {}) =>
    WARGAMES_SEAT_IDS.map((seatId, index) => ({
      seatId,
      label: `Seat ${index + 1}`,
      setup: { agent: overrides[index]?.agent ?? 'claude-code', model: null, options: overrides[index]?.options ?? [], instructions: '' },
      modelDisplay: 'claude-default',
    }));
  const spec = { title: 'Agent Match', seed: 42, seats: makeSeats() };
  try {
    const shellRefusal = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec: { ...spec, seats: makeSeats({ 0: { agent: 'shell' } }) } });
    assert.equal(shellRefusal.status, 409);
    assert.equal(shellRefusal.body.error, '"shell" cannot play Wargames: a seat must be a coding agent');

    const unsafeRefusal = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec: { ...spec, seats: makeSeats({ 1: { options: [{ id: 'effort', value: 'high&calc.exe' }] } }) } });
    assert.equal(unsafeRefusal.status, 400);
    assert.match(String(unsafeRefusal.body.error), /high&calc\.exe/);

    const started = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec });
    assert.equal(started.status, 200);
    assert.deepEqual(started.body, { ok: true, matchId: 'wg-match-1', warning: null });
    assert.equal(startedSpecs.length, 1);
    assert.equal(startedSpecs[0]?.version, 1);
    assert.equal(seatPermissions.length, 6);
    assert.ok(seatPermissions.every(([skip, sane]) => skip === false && sane === false));

    const concurrentRefusal = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec });
    assert.equal(concurrentRefusal.status, 409);
    assert.match(String(concurrentRefusal.body.error), /still seating/);

    const listed = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'matches' });
    assert.equal(listed.status, 200);
    assert.equal(Array.isArray(listed.body.matches) ? listed.body.matches.length : 0, 1);

    const inspected = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'match', match: 'wg-match-1' });
    assert.equal(inspected.status, 200);
    assert.equal((inspected.body.match as { matchId?: string }).matchId, 'wg-match-1');

    const missing = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'match', match: 'wg-missing' });
    assert.equal(missing.status, 404);

    await fixture.spawn(fixture.parent, { prompt: 'start a wargames match' });
    const child = fixture.created.at(-1);
    assert.ok(child);
    const childStart = await fixture.wiring.handle(child, 'wargames', { sub: 'start', spec });
    assert.equal(childStart.status, 403);
    const childAbort = await fixture.wiring.handle(child, 'wargames', { sub: 'abort', match: 'wg-match-1' });
    assert.equal(childAbort.status, 403);

    openSeatIds.add(seatSession.id);
    const aborted = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'abort', match: 'wg-match-1', reason: 'test complete' });
    assert.equal(aborted.status, 200);
    assert.deepEqual(abortedReasons, [['wg-match-1', 'test complete']]);

    const openSeatRefusal = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec });
    assert.equal(openSeatRefusal.status, 409);
    assert.match(String(openSeatRefusal.body.error), /still open/);

    const history = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'history' });
    assert.equal(history.status, 200);
    assert.equal(Array.isArray((history.body.history as { matches?: unknown[] }).matches) ? (history.body.history as { matches: unknown[] }).matches.length : 0, 1);

    seatSession.destroy();
    const restarted = await fixture.wiring.handle(fixture.parent, 'wargames', { sub: 'start', spec });
    assert.equal(restarted.status, 200);
  } finally {
    seatSession.destroy();
    fixture.destroyAll();
  }
});

test('a parent and the child it spawned message each other through their own channel, and no other session can reach it', async () => {
  const fixture = wiringFixture();
  const stranger = new Session({ id: 'stranger', name: 'stranger', path: process.cwd(), ptySpawn: () => fakePty() });
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    assert.match(String(spawned.body.note), /glimmervoid read/);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'fix', 'the', 'HIGH', 'finding'] })).status, 200);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [String(spawned.body.name), 'then', 'push'] })).status, 200);
    const readChannels = async (session: Session, request: Record<string, unknown>) => AgentReadReply.parse((await fixture.wiring.handle(session, 'read', request)).body).channels;
    const childRead = await readChannels(child, {});
    assert.deepEqual(childRead.map(({ sessionId, entries }) => [sessionId, entries.map(({ from, text }) => [from, text])]), [
      ['parent', [['parent', 'fix the HIGH finding'], ['parent', 'then push']]],
    ]);
    assert.deepEqual((await readChannels(child, {}))[0]?.entries, [], 'a read drains what it returned');

    assert.equal((await fixture.wiring.handle(child, 'send', { words: ['fixed', 'and', 'pushed'] })).status, 200);
    const parentRead = await readChannels(fixture.parent, { child: childId });
    assert.deepEqual(parentRead[0]?.entries.map(({ from, text }) => [from, text]), [['child', 'fixed and pushed']]);

    assert.equal((await fixture.wiring.handle(stranger, 'send', { words: [childId, 'hijack'] })).status, 404);
    assert.equal((await fixture.wiring.handle(stranger, 'read', { child: childId })).status, 404);
    assert.equal((await fixture.wiring.handle(stranger, 'close', { child: childId })).status, 404);
    assert.equal((await fixture.wiring.handle(child, 'close', { child: childId })).status, 403);
    assert.equal(fixture.agentSessions.has(childId), true, 'no refused call touched the child');

    assert.deepEqual([(await fixture.wiring.handle(fixture.parent, 'close', { child: childId })).status, fixture.agentSessions.has(childId)], [200, false]);
    assert.equal(fixture.parent.agentSpawnBudget().liveChildren, 0, 'closing a child frees its slot');
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'still', 'there?'] })).status, 409);
  } finally {
    stranger.destroy();
    fixture.destroyAll();
  }
});

test('a snoozed session started by someone else while its channel resume waits at the spawn gate keeps the message waking, so it is typed once the session is idle', async () => {
  const fixture = wiringFixture({ holdSpawnGate: true });
  try {
    const spawning = fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    await fixture.untilSpawnGateHolds();
    fixture.releaseSpawnGate();
    const spawned = await spawning;
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    const resumePrompts: (string | null | undefined)[] = [];
    child.start = async (options = {}) => {
      resumePrompts.push(options.resumePrompt);
      child.transition('user_start');
    };
    child._resumeSessionId = 'conversation-1';
    assert.equal(child.snooze('operator').ok, true);
    await waitFor(() => child.state === STATES.DORMANT, 'child to be snoozed');

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'rebase', 'first'] })).status, 200);
    await fixture.untilSpawnGateHolds();
    await child.start();
    fixture.releaseSpawnGate();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(resumePrompts, [undefined], 'the gated resume does not start a session that is already starting');
    await waitFor(() => fs.existsSync(unreadNoticeFlagPath(childId)), 'the unread notice flag to be set');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fs.existsSync(unreadNoticeFlagPath(childId)), true, 'the unread notice flag stays set for the message the resume did not deliver');
    const channel = AgentReadReply.parse((await fixture.wiring.handle(child, 'read', {})).body).channels;
    assert.deepEqual(channel[0]?.entries.map(({ text }) => text), ['rebase first']);
  } finally {
    fixture.destroyAll();
  }
});

test('a snoozed session wakes for a channel message once the budget hold lifts, resuming its conversation with the message line, and for a queued board answer, while a never-started one stays dormant on a channel message', async () => {
  let budgetHold: string | null = null;
  const fixture = wiringFixture({ budgetHoldReason: () => budgetHold });
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    const resumePrompts: (string | null | undefined)[] = [];
    child.start = async (options = {}) => {
      resumePrompts.push(options.resumePrompt);
      child.transition('user_start');
    };
    child._resumeSessionId = 'conversation-1';
    assert.equal(child.snooze('operator').ok, true);
    await waitFor(() => child.state === STATES.DORMANT, 'child to be snoozed');

    budgetHold = 'daily budget reached';
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'rebase', 'first'] })).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([child.state, resumePrompts], [STATES.DORMANT, []], 'a budget hold keeps a snoozed recipient asleep');

    budgetHold = null;
    fixture.wiring.sessionWakes.noteBudgetHoldReleased();
    await waitFor(() => resumePrompts.length === 1, 'snoozed child to resume once the budget hold lifts');
    assert.notEqual(child.state, STATES.DORMANT);
    assert.match(String(resumePrompts[0]), /\w/, 'the resume carries the channel message line');
    const childRead = AgentReadReply.parse((await fixture.wiring.handle(child, 'read', {})).body).channels;
    assert.deepEqual(childRead[0]?.entries.map(({ text }) => text), ['rebase first'], 'the woken child still reads the message');

    assert.equal(child.snooze('operator').ok, true);
    child._resumeSessionId = null;
    await waitFor(() => child.state === STATES.DORMANT, 'child to be snoozed again');
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'hello'] })).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([child.state, resumePrompts.length], [STATES.DORMANT, 1], 'a dormant session with no saved conversation is not started by a channel message');

    child._resumeSessionId = 'conversation-1';
    assert.equal(child.queueChatMessage('Use the second option', [], 'board-answer').ok, true);
    child.resumeIfSnoozed();
    assert.deepEqual([child.state === STATES.DORMANT, resumePrompts.length], [false, 2], 'a board answer queued for a snoozed session starts it');
  } finally {
    fixture.destroyAll();
  }
});

test('session read pages long messages whole with cut counts across parent, child, and sibling channels and refuses foreign cursors', async () => {
  const fixture = wiringFixture();
  const otherFamilyParent = new Session({ id: 'other-family-parent', name: 'other-family-parent', path: process.cwd(), ptySpawn: () => fakePty() });
  try {
    const firstSpawn = await fixture.spawn(fixture.parent, { prompt: 'worker one' });
    const firstChildId = String(firstSpawn.body.sessionId);
    const firstChild = fixture.created[0];
    await fixture.spawn(fixture.parent, { prompt: 'worker two' });
    const secondChild = fixture.created[1];

    const longReport = `${'a'.repeat(8000)}${'b'.repeat(7000)}`;
    assert.equal((await fixture.wiring.handle(firstChild, 'send', { words: [longReport] })).status, 200);

    const firstPageReply = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: firstChildId })).body);
    const firstPageChannel = firstPageReply.channels[0];
    assert.equal(firstPageChannel?.entries.length, 1);
    assert.equal(firstPageChannel?.entries[0]?.text, 'a'.repeat(8000));
    assert.equal(firstPageChannel?.entries[0]?.truncated, true);
    assert.equal(firstPageChannel?.entries[0]?.offset, 0);
    assert.equal(firstPageChannel?.entries[0]?.totalChars, 15000);
    assert.equal(firstPageChannel?.entries[0]?.remainingChars, 7000);
    const parentCursor = firstPageChannel?.nextCursor;
    assert.equal(typeof parentCursor, 'string');

    assert.equal((await fixture.wiring.handle(otherFamilyParent, 'read', { cursor: parentCursor })).status, 404);
    assert.equal((await fixture.wiring.handle(firstChild, 'read', { cursor: parentCursor })).status, 404);
    assert.equal((await fixture.wiring.handle(secondChild, 'read', { cursor: parentCursor })).status, 404);

    const secondPageReply = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { cursor: parentCursor })).body);
    const secondPageChannel = secondPageReply.channels[0];
    assert.equal(secondPageChannel?.entries[0]?.text, 'b'.repeat(7000));
    assert.equal(secondPageChannel?.entries[0]?.truncated, false);
    assert.equal(secondPageChannel?.entries[0]?.offset, 8000);
    assert.equal(secondPageChannel?.entries[0]?.totalChars, 15000);
    assert.equal(secondPageChannel?.entries[0]?.remainingChars, 0);
    assert.equal(secondPageChannel?.nextCursor, null);
    assert.equal(`${firstPageChannel?.entries[0]?.text}${secondPageChannel?.entries[0]?.text}`, longReport);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'read', { cursor: parentCursor })).status, 404);

    const longSiblingNote = `${'s'.repeat(8000)}${'t'.repeat(7000)}`;
    assert.equal((await fixture.wiring.handle(secondChild, 'send', { words: [longSiblingNote], to: firstChildId })).status, 200);
    const siblingPageOne = AgentReadReply.parse((await fixture.wiring.handle(firstChild, 'read', {})).body).channels[0];
    assert.equal(siblingPageOne?.entries[0]?.truncated, true);
    const childCursor = siblingPageOne?.nextCursor;
    assert.equal(typeof childCursor, 'string');

    assert.equal((await fixture.wiring.handle(otherFamilyParent, 'read', { cursor: childCursor })).status, 404);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'read', { cursor: childCursor })).status, 404);
    assert.equal((await fixture.wiring.handle(secondChild, 'read', { cursor: childCursor })).status, 404);

    const siblingPageTwo = AgentReadReply.parse((await fixture.wiring.handle(firstChild, 'read', { cursor: childCursor })).body).channels[0];
    assert.equal(siblingPageTwo?.nextCursor, null);
    const fullSiblingText = `${siblingPageOne?.entries[0]?.text}${siblingPageTwo?.entries[0]?.text}`;
    assert.equal(fullSiblingText, `${secondChild.name} (${secondChild.id}): ${longSiblingNote}`);
  } finally {
    otherFamilyParent.destroy();
    fixture.destroyAll();
  }
});

test('a Studio branch and its main message each other on a channel opened from the branch link, which a replaced main takes over with one copy of each note, neither starts a session, the branch reaches no other session, and close leaves a branch alone', async () => {
  const branch = new Session({ id: 'branch-server', name: 'parent server', path: process.cwd(), ptySpawn: () => fakePty(), parent: { sessionId: 'parent', box: { id: 'box-server', title: 'server', repoName: 'glimmervoid', stepId: null } } });
  const fixture = wiringFixture({ parentIsStudioMain: true, laneSessions: [branch] });
  try {
    fixture.wiring.linkBranchSession(fixture.parent);
    assert.equal((await fixture.spawn(fixture.parent, { prompt: 'build the ui' })).status, 400, 'the Orchestrator starts no session without a repo and a box');
    assert.equal((await fixture.wiring.handle(branch, 'send', { words: ['need', 'a', 'shared', 'type'] })).status, 200);
    const mainRead = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels;
    assert.deepEqual(mainRead.flatMap(({ sessionId, entries }) => entries.map(({ from, text }) => [sessionId, from, text])), [['branch-server', 'child', 'need a shared type']]);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: ['branch-server', 'add', 'it', 'in', 'server'] })).status, 200);
    const branchRead = AgentReadReply.parse((await fixture.wiring.handle(branch, 'read', {})).body).channels;
    assert.deepEqual(branchRead.flatMap(({ entries }) => entries.map(({ from, text }) => [from, text])), [['parent', 'add it in server']]);
    assert.equal((await fixture.spawn(branch, { prompt: 'write the migration' })).status, 403, 'a branch starts no session of its own');
    const branchToOther = await fixture.wiring.handle(branch, 'send', { words: ['hello'], to: 'someone-else' });
    assert.equal(branchToOther.status, 404);
    assert.match(String((branchToOther.body as { error?: string }).error), /messages only its main/);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'close', { child: 'branch-server' })).status, 409);
    assert.equal(branch._destroyed, false);

    const replacedMain = new Session({ id: 'parent', name: 'parent', path: process.cwd(), isStudioMain: true, ptySpawn: () => fakePty() });
    assert.equal((await fixture.wiring.handle(branch, 'send', { words: ['sent', 'before', 'the', 'replace'] })).status, 200);
    fixture.parent.destroy('replaced');
    fixture.registerParent(replacedMain);
    fixture.wiring.linkBranchSession(replacedMain);
    branch.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    const replacedRead = AgentReadReply.parse((await fixture.wiring.handle(replacedMain, 'read', {})).body).channels;
    assert.equal(replacedRead.flatMap(({ entries }) => entries).filter(({ text }) => /finished a turn/.test(text)).length, 1);
    assert.ok(replacedRead.flatMap(({ entries }) => entries).some(({ text }) => text === 'sent before the replace'), 'unread mail survives the replace');
    replacedMain.destroy();
  } finally {
    branch.destroy();
    fixture.destroyAll();
  }
});

test('a session with a live child refuses snooze and is passed over by the idle sweep, which snoozes the next idle session, then the parent once its child is closed', async () => {
  const fixture = wiringFixture();
  const bystander = new Session({ id: 'bystander', name: 'bystander', path: process.cwd(), ptySpawn: () => fakePty() });
  const idleSessions = new Map([[fixture.parent.id, fixture.parent], [bystander.id, bystander]]);
  const health = createBackendHealth({
    sessions: idleSessions,
    getAllSessions: () => [...idleSessions.values()],
    sessionDataClients: new Map(),
    nowMs: () => Date.now() + 60_000,
    getMemoryGateStatus: () => ({ headroomBytes: 0, headroomReadAtMs: null, heldStartCount: 0 }),
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
    controlWss: { clients: new Set() },
    viewerControlClientCount: () => 0,
    dataWss: { clients: new Set() },
    broadcastControl: () => {},
  });
  try {
    for (const idleSession of idleSessions.values()) {
      await idleSession.start();
      idleSession.transition('first_output');
      idleSession.setResumeConversation(`conversation-of-${idleSession.id}`);
    }
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const child = fixture.created[0];

    assert.deepEqual(fixture.parent.snooze('operator'), { ok: false, reason: 'has-children' });
    assert.deepEqual(await health.runIdleHibernationSweep(), ['bystander']);
    assert.deepEqual([fixture.parent.state, child._destroyed], [STATES.IDLE, false], 'the parent stays awake and its child lives');

    assert.equal((await fixture.wiring.handle(fixture.parent, 'close', { child: String(spawned.body.sessionId) })).status, 200);
    assert.deepEqual(await health.runIdleHibernationSweep(), ['parent']);
    assert.equal(fixture.parent.state, STATES.DORMANT);
  } finally {
    clearInterval(health.healthInterval);
    bystander.destroy();
    fixture.destroyAll();
  }
});

test('newly idle and recently viewed sessions are protected across the 60s hibernation grace window under memory pressure, and every sweep snooze logs its id, path, and headroom', async () => {
  const reloading = new Session({ id: 'reloading', name: 'reloading', path: process.cwd(), ptySpawn: () => fakePty() });
  const freshUnviewed = new Session({ id: 'fresh-unviewed', name: 'fresh-unviewed', path: process.cwd(), ptySpawn: () => fakePty() });
  const staleUnviewed = new Session({ id: 'stale-unviewed', name: 'stale-unviewed', path: process.cwd(), ptySpawn: () => fakePty() });
  const nowBase = Date.now();
  let currentNowMs = nowBase + 5_000;
  const pressureViewerLeftAtMs = new Map<string, number>([[reloading.id, nowBase]]);
  const pressureLogs: string[] = [];
  const pressureSessions = new Map([[reloading.id, reloading], [freshUnviewed.id, freshUnviewed], [staleUnviewed.id, staleUnviewed]]);
  const pressureHealth = createBackendHealth({
    sessions: pressureSessions,
    getAllSessions: () => [...pressureSessions.values()],
    sessionDataClients: new Map(),
    lastTerminalViewerLeftAtMs: pressureViewerLeftAtMs,
    nowMs: () => currentNowMs,
    getMemoryGateStatus: () => ({ headroomBytes: 0, headroomReadAtMs: null, heldStartCount: 0 }),
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
    controlWss: { clients: new Set() },
    viewerControlClientCount: () => 0,
    dataWss: { clients: new Set() },
    broadcastControl: () => {},
    logger: { log: (line: string) => pressureLogs.push(line) },
  });
  const persistedConfig: { projects: Record<string, unknown>[] } = { projects: [{ id: staleUnviewed.id }] };
  const statusFrames: Record<string, unknown>[] = [];
  createSessionEventWiring({
    configStore: { save: (mutate: (config: typeof persistedConfig) => void) => { mutate(persistedConfig); return persistedConfig; } },
    config: persistedConfig,
    recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: (message: Record<string, unknown>) => { statusFrames.push(message); },
    telegramChannel: { noteStateChange: () => {}, recheck: () => {} },
    notificationManager: { acknowledge: () => {}, trigger: () => {}, noteOperatorActivity: () => {} },
    attachSessionPrLink: () => {},
    closeSessionDataClients: () => {},
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  })(staleUnviewed);
  const lastSnoozeCauseSent = () => statusFrames.findLast((frame) => frame.type === 'session-status' && frame.snoozeCause !== undefined)?.snoozeCause;
  try {
    for (const idleSession of [reloading, freshUnviewed, staleUnviewed]) {
      await idleSession.start();
      idleSession.transition('first_output');
      idleSession.setResumeConversation(`conversation-of-${idleSession.id}`);
    }
    reloading.stateSince = nowBase - 120_000;
    freshUnviewed.stateSince = nowBase;
    staleUnviewed.stateSince = nowBase - 65_000;

    assert.deepEqual(await pressureHealth.runIdleHibernationSweep(), [staleUnviewed.id], 'under memory pressure, only the stale unviewed session is snoozed while reloading and newly idle sessions stay awake');
    assert.equal(reloading.state, STATES.IDLE);
    assert.equal(freshUnviewed.state, STATES.IDLE);
    assert.equal(staleUnviewed.state, STATES.DORMANT);
    assert.equal(staleUnviewed.toSnapshot().snoozeCause, 'memory');
    await waitFor(() => lastSnoozeCauseSent() === 'memory', 'the memory snooze cause to reach the dashboard');
    assert.equal(persistedConfig.projects[0].snoozeCause, 'memory', 'the cause is persisted so a restarted server still knows the session slept for memory');
    assert.equal(new Session({ id: 'restored', name: 'restored', path: process.cwd(), ptySpawn: () => fakePty(), snoozeCause: 'memory' }).toSnapshot().snoozeCause, 'memory');
    createBudgetSessionPauser(() => [staleUnviewed], () => currentNowMs)('start');
    assert.equal(staleUnviewed.snoozeCause, 'budget', 'a budget hold takes over a memory snooze so a returning viewer does not wake it');
    await waitFor(() => lastSnoozeCauseSent() === 'budget', 'the budget snooze cause to reach the dashboard');
    assert.equal(persistedConfig.projects[0].snoozeCause, 'budget');
    assert.deepEqual(pressureLogs, ['[health] snoozed session stale-unviewed (path=memory, headroom=0MB)']);

    assert.deepEqual(await pressureHealth.runIdleHibernationSweep(), [], 'neither the reloading session nor the newly idle unviewed session is snoozed inside the 60s grace window');
    assert.equal(reloading.state, STATES.IDLE);
    assert.equal(freshUnviewed.state, STATES.IDLE);

    currentNowMs = nowBase + 60_000;
    assert.deepEqual(await pressureHealth.runIdleHibernationSweep(), [reloading.id], 'once the grace window expires, memory pressure snoozes the oldest eligible idle session first');
    assert.equal(reloading.state, STATES.DORMANT);
    assert.equal(freshUnviewed.state, STATES.IDLE);

    assert.deepEqual(await pressureHealth.runIdleHibernationSweep(), [freshUnviewed.id], 'once the grace window expires, memory pressure snoozes the previously unviewed session on the next sweep');
    assert.equal(freshUnviewed.state, STATES.DORMANT);
    assert.deepEqual(pressureLogs, [
      '[health] snoozed session stale-unviewed (path=memory, headroom=0MB)',
      '[health] snoozed session reloading (path=memory, headroom=0MB)',
      '[health] snoozed session fresh-unviewed (path=memory, headroom=0MB)',
    ]);
  } finally {
    clearInterval(pressureHealth.healthInterval);
    reloading.destroy();
    freshUnviewed.destroy();
    staleUnviewed.destroy();
  }
});

test('a session open in Chat with no terminal grid claim is protected from memory-pressure sweeps until its viewer pauses output or disconnects', async () => {
  const chatSession = new Session({ id: 'open-in-chat', name: 'open-in-chat', path: process.cwd(), ptySpawn: () => fakePty() });
  const pausedSession = new Session({ id: 'prewarmed-paused', name: 'prewarmed-paused', path: process.cwd(), ptySpawn: () => fakePty() });
  const liveSessions = new Map([[chatSession.id, chatSession], [pausedSession.id, pausedSession]]);
  const server = http.createServer();
  const webSockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: ['127.0.0.1', 'localhost'],
    listenerPortsFor: () => [port],
    tokenMatches: () => true,
    getSession: (id) => liveSessions.get(id) ?? null,
    logger: { warn: () => {} },
  });
  webSockets.attachDataConnection();
  server.on('upgrade', (request, socket, head) => webSockets.handleUpgrade(request, socket, head));
  const port = await listenOnLoopback(server);

  const nowBase = Date.now();
  let currentNowMs = nowBase + 120_000;
  const health = createBackendHealth({
    sessions: liveSessions,
    getAllSessions: () => [...liveSessions.values()],
    sessionDataClients: webSockets.sessionDataClients,
    sessionViewerStates: webSockets.sessionViewerStates,
    lastTerminalViewerLeftAtMs: webSockets.lastTerminalViewerLeftAtMs,
    nowMs: () => currentNowMs,
    getMemoryGateStatus: () => ({ headroomBytes: 0, headroomReadAtMs: null, heldStartCount: 0 }),
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
    controlWss: webSockets.controlWss,
    viewerControlClientCount: () => 1,
    dataWss: webSockets.dataWss,
    broadcastControl: () => {},
    logger: { log: () => {} },
  });

  const openSockets: WebSocket[] = [];
  const connectData = async (urlPath: string): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, { headers: { origin: `http://127.0.0.1:${port}` } });
    openSockets.push(socket);
    await once(socket, 'open');
    return socket;
  };

  try {
    for (const idleSession of [chatSession, pausedSession]) {
      await idleSession.start();
      idleSession.transition('first_output');
      idleSession.setResumeConversation(`conversation-of-${idleSession.id}`);
      idleSession.stateSince = nowBase - 300_000;
    }

    const chatSocket = await connectData(`/terminals/${chatSession.id}?token=test&attach=screen`);
    await connectData(`/terminals/${pausedSession.id}?token=test&attach=screen&${DATA_ATTACH_OUTPUT_PARAM}=${DATA_ATTACH_PAUSED_OUTPUT}`);
    await waitFor(
      () => (webSockets.sessionDataClients.get(chatSession.id)?.size ?? 0) === 1
        && (webSockets.sessionDataClients.get(pausedSession.id)?.size ?? 0) === 1,
      'both data sockets wired',
      2_000,
    );

    chatSocket.send(JSON.stringify({ type: 'claim', cols: 80, rows: 24 }));
    await waitFor(() => {
      const clients = webSockets.sessionDataClients.get(chatSession.id);
      return clients !== undefined && [...clients.values()].some((size) => size !== null);
    }, 'chat socket claimed', 2_000);
    chatSocket.send(JSON.stringify({ type: 'unview' }));
    await waitFor(() => {
      const clients = webSockets.sessionDataClients.get(chatSession.id);
      return clients !== undefined && [...clients.values()].every((size) => size === null);
    }, 'chat socket unviewed', 2_000);

    assert.deepEqual(
      await health.runIdleHibernationSweep(),
      [pausedSession.id],
      'a paused prewarmed socket does not block snooze, while an unpaused Chat session with no terminal claim stays awake past 60s under memory pressure',
    );
    assert.equal(chatSession.state, STATES.IDLE);
    assert.equal(pausedSession.state, STATES.DORMANT);

    assert.deepEqual(await health.runIdleHibernationSweep(), [], 'the open Chat session stays awake on subsequent sweeps');
    assert.equal(chatSession.state, STATES.IDLE);

    chatSocket.send(JSON.stringify({ type: 'pause-output' }));
    await waitFor(() => webSockets.lastTerminalViewerLeftAtMs.has(chatSession.id), 'pause-output records viewer-left time', 2_000);
    const leftAtMs = webSockets.lastTerminalViewerLeftAtMs.get(chatSession.id) ?? 0;

    currentNowMs = leftAtMs + 5_000;
    assert.deepEqual(await health.runIdleHibernationSweep(), [], 'pausing output starts the 60s grace window');

    currentNowMs = leftAtMs + 60_000;
    assert.deepEqual(await health.runIdleHibernationSweep(), [chatSession.id], 'once the 60s grace window expires after pause-output, the session snoozes');
    assert.equal(chatSession.state, STATES.DORMANT);
  } finally {
    for (const socket of openSockets) socket.close();
    clearInterval(health.healthInterval);
    webSockets.controlWss.close();
    webSockets.dataWss.close();
    await closeServer(server);
    chatSession.destroy();
    pausedSession.destroy();
  }
});

test('non-terminal ACP sessions stay awake while a dashboard shows Studio and for the grace after it leaves, hibernate when no dashboard shows Studio, and wake when chat-send arrives', async (t) => {
  const acpSession = new Session({
    id: 'acp-studio-main',
    name: 'Orchestrator',
    path: process.cwd(),
    isStudioMain: true,
    driver: {
      kind: 'acp',
      command: { file: stableLauncherPath(), args: [path.resolve('harness/browser/fake-acp-agent.ts')] },
      mcpServers: [],
      clientVersion: 'test',
    },
  });
  const liveSessions = new Map([[acpSession.id, acpSession]]);
  const webSockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: ['127.0.0.1', 'localhost'],
    listenerPortsFor: () => [],
    tokenMatches: () => true,
    getSession: (id) => liveSessions.get(id) ?? null,
    logger: { warn: () => {} },
  });
  const health = createBackendHealth({
    sessions: liveSessions,
    getAllSessions: () => [...liveSessions.values()],
    sessionDataClients: new Map(),
    studioViewerState: webSockets.studioViewerState,
    nowMs: () => Date.now(),
    getMemoryGateStatus: () => ({ headroomBytes: 0, headroomReadAtMs: null, heldStartCount: 0 }),
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
    controlWss: { clients: new Set() },
    viewerControlClientCount: () => 1,
    dataWss: { clients: new Set() },
    broadcastControl: () => {},
  });
  const config: GlimmervoidConfig = { projects: [] };
  const control = connectControl<{ type: string; ok?: boolean; id?: string }>(createControlServer(controlDeps(config, { sessions: liveSessions, noteStudioShown: webSockets.noteStudioShown })));
  try {
    await acpSession.start();
    await waitFor(() => acpSession.state === STATES.IDLE && acpSession.resumeSessionId !== null, 'ACP session to reach IDLE with resume id', 10_000);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(60_000);
    control.send({ type: 'studio-shown', isShown: true });
    assert.deepEqual(await health.runIdleHibernationSweep(), [], 'a non-terminal ACP session is not snoozed under memory pressure while a dashboard shows Studio');
    assert.equal(acpSession.state, STATES.IDLE);

    control.send({ type: 'studio-shown', isShown: false });
    t.mock.timers.tick(59_000);
    assert.deepEqual(await health.runIdleHibernationSweep(), [], 'the last dashboard leaving Studio keeps the session awake for the hibernation grace');

    t.mock.timers.tick(1_000);
    assert.deepEqual(await health.runIdleHibernationSweep(), [acpSession.id], 'an idle ACP session hibernates once the grace passes, though a dashboard is still connected on another page');
    t.mock.timers.reset();
    await waitFor(() => acpSession.state === STATES.DORMANT, 'ACP session to enter DORMANT after snooze', 5_000);

    const replyTexts: string[] = [];
    acpSession.on('driver-update', ({ update }: { update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } }) => {
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        replyTexts.push(update.content.text);
      }
    });
    const pauseForBudget = createBudgetSessionPauser(() => [acpSession], () => Date.now());
    const pausedAtMs = Date.now();
    control.send({ type: 'chat-send', id: acpSession.id, text: 'Where does tax get added?' });
    const sendReply = control.sent.find((frame) => frame.type === 'chat-send-result');
    assert.equal(sendReply?.ok, true);
    assert.ok(acpSession.lastOperatorActivityAt >= pausedAtMs, 'chat-send records operator activity so budget-hold repause does not re-snooze the woken session');
    assert.equal(acpSession._lastOperatorInputAt, Number.NEGATIVE_INFINITY, 'chat-send leaves _lastOperatorInputAt untouched so PTY canSubmit typed-over protection is never armed');
    await waitFor(() => replyTexts.some((text) => text.includes('Tax is added in src/checkout/checkout.js.')), 'woken ACP session to answer queued chat prompt', 10_000);
    await waitFor(() => acpSession.state === STATES.COMPLETE || acpSession.state === STATES.IDLE, 'woken ACP session to finish its turn before budget hold', 5_000);
    assert.deepEqual(pauseForBudget('start'), ['Orchestrator']);
    await waitFor(() => acpSession.state === STATES.DORMANT, 'budget-held ACP session to enter DORMANT', 5_000);
    control.send({ type: 'chat-send', id: acpSession.id, text: 'Where does tax get added?' });
    await waitFor(() => acpSession.state !== STATES.DORMANT, 'woken ACP session to leave DORMANT before budget-hold continue', 5_000);
    assert.deepEqual(pauseForBudget('continue'), [], 'budget-hold continue recognizes chat-send as an operator wake');
  } finally {
    clearInterval(health.healthInterval);
    webSockets.controlWss.close();
    webSockets.dataWss.close();
    acpSession.destroy();
  }
});

test('a Studio main refuses snooze while a branch agent is live, and a budget hold pauses its branches first, snoozing one and stopping one with no conversation, so the main ends dormant, not killed, and once restarted waits for a branch the operator is using', async () => {
  const studioBranch = (id: string, title: string) => new Session({ id, name: `parent ${title}`, path: process.cwd(), ptySpawn: () => fakePty(), parent: { sessionId: 'parent', box: { id: `box-${title}`, title, repoName: 'glimmervoid', stepId: null } } });
  const resumableBranch = studioBranch('branch-server', 'server');
  const branchWithoutConversation = studioBranch('branch-ui', 'ui');
  const studioSessions = [resumableBranch, branchWithoutConversation];
  const fixture = wiringFixture({ parentIsStudioMain: true, laneSessions: studioSessions });
  const pauseForBudget = createBudgetSessionPauser(() => [fixture.parent, ...studioSessions], () => 1_000_000);
  try {
    for (const studioSession of [fixture.parent, ...studioSessions]) {
      await studioSession.start();
      studioSession.transition('first_output');
    }
    fixture.parent.setResumeConversation('conversation-of-main');
    resumableBranch.setResumeConversation('conversation-of-server');
    fixture.wiring.linkBranchSession(fixture.parent);

    assert.deepEqual(fixture.parent.snooze('operator'), { ok: false, reason: 'has-children' });
    assert.deepEqual(pauseForBudget('start'), ['parent server', 'parent ui', 'parent']);
    assert.deepEqual([resumableBranch.state, branchWithoutConversation.state, fixture.parent.state], [STATES.DORMANT, STATES.DONE, STATES.DORMANT]);

    for (const restartedSession of [fixture.parent, resumableBranch]) {
      await restartedSession._handlePtyExit(0, null);
      await restartedSession.start();
      restartedSession.transition('first_output');
    }
    resumableBranch.noteOperatorInput('y');
    assert.deepEqual(pauseForBudget('continue'), []);
    assert.equal(fixture.parent.state, STATES.IDLE, 'the restarted main is neither snoozed nor killed while the operator works in its branch');

    assert.deepEqual(resumableBranch.snooze('operator'), { ok: true });
    assert.deepEqual(pauseForBudget('continue'), ['parent']);
    assert.equal(fixture.parent.state, STATES.DORMANT);
  } finally {
    for (const studioSession of studioSessions) studioSession.destroy();
    fixture.destroyAll();
  }
});

test('siblings the same parent spawned message each other and see each other\'s file claims, and no other session can',async () => {
  const fixture = wiringFixture();
  const stranger = new Session({ id: 'stranger', name: 'stranger', path: process.cwd(), ptySpawn: () => fakePty() });
  try {
    const first = await fixture.spawn(fixture.parent, { prompt: 'build the api' });
    const second = await fixture.spawn(fixture.parent, { prompt: 'build the ui' });
    const [firstChild, secondChild] = fixture.created;
    const firstId = String(first.body.sessionId);
    const secondId = String(second.body.sessionId);
    assert.equal((await fixture.wiring.handle(firstChild, 'send', { words: ['the', 'api', 'shape', 'changed'], to: secondId })).status, 200);
    const secondRead = AgentReadReply.parse((await fixture.wiring.handle(secondChild, 'read', {})).body).channels;
    assert.deepEqual(secondRead.flatMap(({ entries }) => entries.map(({ from, text }) => [from, text])), [['sibling', `${firstChild.name} (${firstId}): the api shape changed`]]);
    assert.equal((await fixture.wiring.handle(stranger, 'send', { words: ['hijack'], to: secondId })).status, 404);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: ['hello'], to: secondId })).status, 404);

    const firstClaim = AgentClaimReply.parse((await fixture.wiring.handle(firstChild, 'claim', { sub: 'add', path: 'server/api.ts' })).body);
    assert.ok('claimed' in firstClaim && /until it ends/.test(firstClaim.note));
    const secondClaim = AgentClaimReply.parse((await fixture.wiring.handle(secondChild, 'claim', { sub: 'add', path: 'server/api.ts' })).body);
    assert.ok('claimed' in secondClaim);
    assert.match(secondClaim.note, /already claimed server\/api.ts/);
    assert.equal((await fixture.wiring.handle(secondChild, 'claim', { sub: 'add', path: '../outside.ts' })).status, 400);
    assert.equal((await fixture.wiring.handle(secondChild, 'claim', { sub: 'release', path: 'server/api.ts' })).status, 404);
    fixture.agentSessions.delete(firstId);
    const listed = AgentClaimReply.parse((await fixture.wiring.handle(secondChild, 'claim', { sub: 'list' })).body);
    assert.deepEqual('claims' in listed ? listed.claims : null, [], 'a claim ends with its session');
  } finally {
    stranger.destroy();
    fixture.destroyAll();
  }
});

interface StubbedWorktree {
  log: string[];
  finishReap: () => void;
  worktreeDir: string;
  branch: string;
}

function stubChildWorktree(child: Session, { dirty }: { dirty: boolean }): StubbedWorktree {
  const log: string[] = [];
  const worktreeDir = `/worktrees/${child.id}`;
  const branch = `glimmervoid/session/${child.id}`;
  let carry: { worktreeDir: string; branch: string | null; base: string | null } | null = { worktreeDir, branch, base: 'main' };
  let finishReap = () => {};
  const reap = new Promise<void>((resolve) => { finishReap = () => { log.push('reaped'); resolve(); }; });
  child.getWorktreeCarry = () => carry;
  child.hasUnmergedWork = async () => dirty;
  child._awaitPendingReaps = () => reap;
  child.discardWorktree = async () => { log.push('discard'); carry = null; };
  child.discardWorktreeIfClean = async () => {
    if (dirty) return false;
    log.push('discard-if-clean');
    carry = null;
    return true;
  };
  return { log, finishReap: () => finishReap(), worktreeDir, branch };
}

async function settleTurns(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function glimmervoidNotes(fixture: ReturnType<typeof wiringFixture>): Promise<string[]> {
  const channels = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels;
  return channels.flatMap(({ entries }) => entries.filter(({ from }) => from === 'glimmervoid').map(({ text }) => text));
}

test('closing a clean child discards its worktree and deletes its Sane YOLO temp folder only after the killed tree is reaped, and posts the closing parent no end note', async () => {
  let worktree: StubbedWorktree | null = null;
  const fixture = wiringFixture();
  const attentionNotes: string[] = [];
  fixture.parent.raiseAttention = (_origin, note) => { attentionNotes.push(note); return { ok: true, pending: false }; };
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    worktree = stubChildWorktree(fixture.created[0], { dirty: false });
    const childTempFolder = path.join(glimmervoidHomeDir(), 'sane-yolo-temp', childId);
    ensureSessionTempFolder(childId);
    fs.mkdirSync(path.join(childTempFolder, 'scratchpad'));
    assert.match(String(spawned.body.note), /--discard/);

    assert.deepEqual([(await fixture.wiring.handle(fixture.parent, 'close', { child: childId })).status, fixture.agentSessions.has(childId)], [200, false]);
    await settleTurns();
    assert.deepEqual(worktree.log, [], 'nothing is discarded while the killed tree may still hold the checkout');
    assert.equal(fs.existsSync(childTempFolder), true, 'the temp folder stays while the killed tree may still write to it');
    worktree.finishReap();
    await settleTurns();
    assert.deepEqual(worktree.log, ['reaped', 'discard-if-clean']);
    await waitFor(() => !fs.existsSync(childTempFolder), 'the temp folder is gone once the tree is reaped');
    assert.deepEqual(await glimmervoidNotes(fixture), []);
    assert.deepEqual(attentionNotes, []);
  } finally {
    fixture.destroyAll();
  }
});

test('closing a child holding unpushed work is refused until --discard, which discards it unconditionally', async () => {
  const fixture = wiringFixture();
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    const worktree = stubChildWorktree(fixture.created[0], { dirty: true });

    const refused = await fixture.wiring.handle(fixture.parent, 'close', { child: childId });
    assert.equal(refused.status, 409);
    const refusalText = String(refused.body.error);
    for (const fragment of [worktree.branch, worktree.worktreeDir, 'push', `session send to child ${childId}`, 'discard']) {
      assert.ok(refusalText.includes(fragment), `the refusal names ${fragment}`);
    }
    assert.equal(fixture.agentSessions.has(childId), true, 'a refused close leaves the child running');

    assert.deepEqual([(await fixture.wiring.handle(fixture.parent, 'close', { child: childId, discard: true })).status, fixture.agentSessions.has(childId)], [200, false]);
    worktree.finishReap();
    await settleTurns();
    assert.deepEqual(worktree.log, ['reaped', 'discard']);
    assert.deepEqual(await glimmervoidNotes(fixture), []);
  } finally {
    fixture.destroyAll();
  }
});

test('a parent that ends discards its clean children and keeps a dirty one, flagging the operator with its branch and path', async () => {
  const fixture = wiringFixture();
  const attentionNotes: string[] = [];
  fixture.parent.raiseAttention = (_origin, note) => { attentionNotes.push(note); return { ok: true, pending: false }; };
  try {
    await fixture.spawn(fixture.parent, { prompt: 'clean slice' });
    await fixture.spawn(fixture.parent, { prompt: 'dirty slice' });
    const clean = stubChildWorktree(fixture.created[0], { dirty: false });
    const dirty = stubChildWorktree(fixture.created[1], { dirty: true });

    fixture.parent.emit('exit', { exitCode: 0, signal: null, reason: null });
    assert.equal(fixture.agentSessions.size, 0, 'the parent ending ends its children');
    clean.finishReap();
    dirty.finishReap();
    await settleTurns();
    assert.deepEqual([clean.log, dirty.log], [['reaped', 'discard-if-clean'], ['reaped']]);
    assert.equal(attentionNotes.length, 1);
    assert.ok(attentionNotes[0]?.includes(dirty.branch) && attentionNotes[0]?.includes(dirty.worktreeDir));
    const notes = await glimmervoidNotes(fixture);
    assert.ok(notes.some((text) => text.includes(`its worktree was kept: branch ${dirty.branch} at ${dirty.worktreeDir}`)));
  } finally {
    fixture.destroyAll();
  }
});

test('a child that exits by itself holding unpushed work keeps its worktree, tells the parent and flags the operator', async () => {
  const fixture = wiringFixture();
  const attentionNotes: string[] = [];
  fixture.parent.raiseAttention = (_origin, note) => { attentionNotes.push(note); return { ok: true, pending: false }; };
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    const worktree = stubChildWorktree(child, { dirty: true });

    child.emit('exit', { exitCode: 0, signal: null, reason: null });
    worktree.finishReap();
    await settleTurns();
    assert.equal(fixture.agentSessions.has(childId), false);
    assert.deepEqual(worktree.log, ['reaped']);
    assert.equal(attentionNotes.length, 1);
    assert.ok((await glimmervoidNotes(fixture)).some((text) => text.includes('so its worktree was kept') && text.includes(worktree.worktreeDir)));
  } finally {
    fixture.destroyAll();
  }
});

test('a parent the operator removes takes a dirty child worktree with it, discarding it unconditionally', async () => {
  const fixture = wiringFixture();
  const attentionResults: unknown[] = [];
  const realRaiseAttention = fixture.parent.raiseAttention.bind(fixture.parent);
  fixture.parent.raiseAttention = (_origin, note) => {
    const result = realRaiseAttention(_origin, note);
    attentionResults.push(result);
    return result;
  };
  try {
    await fixture.spawn(fixture.parent, { prompt: 'dirty slice' });
    const dirty = stubChildWorktree(fixture.created[0], { dirty: true });

    fixture.parent.destroy();
    fixture.registerParent(null);
    dirty.finishReap();
    await settleTurns();
    assert.deepEqual(dirty.log, ['reaped', 'discard']);
    assert.deepEqual(attentionResults, []);
  } finally {
    fixture.destroyAll();
  }
});

test('a parent rebuilt under the same id keeps a dirty child worktree and flags the successor with its branch and path', async () => {
  const fixture = wiringFixture();
  const originalNotes: string[] = [];
  const successorNotes: string[] = [];
  fixture.parent.raiseAttention = (_origin, note) => { originalNotes.push(note); return { ok: true, pending: false }; };
  const successor = new Session({ id: fixture.parent.id, name: 'parent', path: process.cwd(), ptySpawn: () => fakePty() });
  successor.raiseAttention = (_origin, note) => { successorNotes.push(note); return { ok: true, pending: false }; };
  try {
    await fixture.spawn(fixture.parent, { prompt: 'dirty slice' });
    const dirty = stubChildWorktree(fixture.created[0], { dirty: true });

    fixture.parent.destroy();
    fixture.registerParent(successor);
    dirty.finishReap();
    await settleTurns();
    assert.deepEqual(dirty.log, ['reaped']);
    assert.deepEqual(originalNotes, []);
    assert.equal(successorNotes.length, 1);
    assert.ok(successorNotes[0]?.includes(dirty.branch) && successorNotes[0]?.includes(dirty.worktreeDir));
  } finally {
    successor.destroy();
    fixture.destroyAll();
  }
});

test('a child closed while its worktree is still being created discards that worktree once its start settles', async () => {
  const calls: string[] = [];
  let releaseCreate = () => {};
  const createHeld = new Promise<void>((resolve) => { releaseCreate = resolve; });
  const unused = async (): Promise<never> => { throw new Error('not used by this test'); };
  const fixture = wiringFixture({
    childGitWorkspace: {
      detectDefaultBranch: async () => { calls.push('detectDefaultBranch'); return 'main'; },
      create: async () => {
        calls.push('create');
        await createHeld;
        calls.push('created');
        return { cwd: '/worktrees/held-child', isGit: true, branch: 'glimmervoid/session/held-child', base: 'main' };
      },
      populate: () => undefined,
      hasUnmergedWork: async () => true,
      discard: async () => { calls.push('discard'); },
      mergeBack: unused,
      mergeKeep: unused,
      rebaseOnly: unused,
    },
  });
  try {
    const spawning = fixture.spawn(fixture.parent, { prompt: 'build the slice' });
    while (!calls.includes('create')) await new Promise((resolve) => setImmediate(resolve));
    const child = fixture.created[0];

    const closed = await fixture.wiring.handle(fixture.parent, 'close', { child: child.id, discard: true });
    releaseCreate();
    const spawned = await spawning;
    await settleTurns();
    assert.deepEqual([closed.status, spawned.status], [200, 500]);
    assert.deepEqual(calls, ['detectDefaultBranch', 'create', 'created', 'discard']);
    assert.equal(child.getWorktreeCarry(), null);
  } finally {
    fixture.destroyAll();
  }
});

for (const ending of [
  { how: 'operator removal', end: (child: Session) => child.destroy(), note: 'ended: closed by the operator, and its worktree was discarded' },
  { how: 'its own exit', end: (child: Session) => child.emit('exit', { exitCode: 0, signal: null, reason: null }), note: 'ended: exited by itself, and its worktree was discarded' },
]) {
  test(`a child ending by ${ending.how} wakes its parent only until the parent has read from it, and says how it ended`, async () => {
    const { clock, advanceBy } = manualClock();
    for (const hasParentRead of [true, false]) {
      const fixture = wiringFixture({ clock });
      const pasted: string[] = [];
      settleDeliveriesOnClock(fixture.parent, clock, (text) => pasted.push(text));
      fixture.parent.write = () => {};
      try {
        const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the title screen' });
        const childId = String(spawned.body.sessionId);
        const child = fixture.created[0];
        const worktree = stubChildWorktree(child, { dirty: false });
        fixture.parent.transition('user_start');
        fixture.parent.transition('spawn_success', { spawnCwdExists: true });
        fixture.parent.transition('first_output');
        if (hasParentRead) {
          await fixture.wiring.handle(child, 'send', { words: ['title screen landed'] });
          advanceBy(60_000);
          await fixture.wiring.handle(fixture.parent, 'read', { child: childId });
        }
        pasted.length = 0;

        ending.end(child);
        worktree.finishReap();
        await settleTurns();
        advanceBy(60_000);
        assert.equal(pasted.length, hasParentRead ? 0 : 1, `woken at the end with hasParentRead=${hasParentRead}`);
        fixture.parent.transition('new_output');
        fixture.parent.transition('task_complete');
        assert.equal(fixture.parent.state, STATES.COMPLETE);
        advanceBy(60_000);
        if (hasParentRead) assert.equal(pasted.length, 0, 'the silent note never wakes the parent on a later turn end');
        assert.deepEqual(await glimmervoidNotes(fixture), [`${String(spawned.body.name)} ${ending.note}`]);
      } finally {
        fixture.destroyAll();
      }
    }
  });
}

test('a child that fails wakes its parent even after the parent read its report', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const pasted: string[] = [];
  settleDeliveriesOnClock(fixture.parent, clock, (text) => pasted.push(text));
  fixture.parent.write = () => {};
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build the title screen' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    fixture.parent.transition('user_start');
    fixture.parent.transition('spawn_success', { spawnCwdExists: true });
    fixture.parent.transition('first_output');
    await fixture.wiring.handle(child, 'send', { words: ['title screen landed'] });
    advanceBy(60_000);
    await fixture.wiring.handle(fixture.parent, 'read', { child: childId });
    pasted.length = 0;

    child.emit('state-change', { from: STATES.RUNNING, to: STATES.DONE });
    advanceBy(60_000);
    assert.equal(pasted.length, 0, 'a clean exit after the report is silent');
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.FAILED });
    advanceBy(60_000);
    assert.equal(pasted.length, 1, 'a failure wakes');
  } finally {
    fixture.destroyAll();
  }
});

test('a spawned child that stops wakes its idle parent with one submitted line each time, past ten with no operator input, and waits while the operator types', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  const attentionNotes: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  fixture.parent.raiseAttention = (_origin, note) => { attentionNotes.push(note); return { ok: true, pending: false }; };
  const pasted = () => written.filter((text) => text.startsWith('\x1b[200~')).map((text) => text.slice(6, -6));
  const enters = () => written.filter((text) => text === '\r');
  const wakeDeliveryDeadlineMs = 10_000;
  const waitNegativeSubmitWindow = () => new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 50));
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    assert.equal(fixture.parent.state, STATES.IDLE);
    const triggerChildIdle = () => {
      child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
      advanceBy(1000);
    };

    child.emit('hook-event', { event: 'Stop', payload: { last_assistant_message: 'held U2 over a HIGH finding' } });
    triggerChildIdle();
    await waitFor(() => enters().length === 1, 'first child wake submitted', wakeDeliveryDeadlineMs);
    assert.deepEqual(pasted(), [`Glimmervoid: ${String(spawned.body.name)}, the session you spawned, has news. Run glimmervoid read ${childId} and act on it.`]);
    assert.deepEqual(enters(), ['\r']);
    const notes = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels[0]?.entries ?? [];
    assert.deepEqual(notes.map(({ from }) => from), ['glimmervoid']);
    assert.match(notes[0]?.text ?? '', /finished a turn and is Idle\. Its last message:\nheld U2 over a HIGH finding$/);

    for (let turn = 0; turn < 10; turn += 1) {
      advanceBy(WAKE_TURN_START_TIMEOUT_MS);
      triggerChildIdle();
      await waitFor(() => enters().length === turn + 2, `child wake ${turn + 2} submitted`, wakeDeliveryDeadlineMs);
    }
    assert.deepEqual([pasted().length, enters().length, attentionNotes.length], [11, 11, 0], 'the eleventh wake is typed with no operator input and nothing flags the operator');

    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    fixture.parent.emit('operator-input');
    triggerChildIdle();
    await waitNegativeSubmitWindow();
    assert.equal(pasted().length, 11, 'no wake while the operator typed in the last 30 seconds');
    advanceBy(30_000);
    advanceBy(1000);
    await waitFor(() => enters().length === 12, 'held wake submitted after operator hold-off', wakeDeliveryDeadlineMs);
    assert.deepEqual([pasted().length, enters().length], [12, 12], 'the held wake fires after the hold-off');

    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    fixture.parent.noteOperatorInput('2. not right now 4.');
    triggerChildIdle();
    advanceBy(120_000);
    await waitNegativeSubmitWindow();
    assert.equal(pasted().length, 12, 'no wake lands in an unsent operator draft, however long the operator pauses');
    fixture.parent.noteOperatorInput('\x15');
    await waitNegativeSubmitWindow();
    advanceBy(31_000);
    await waitFor(() => enters().length === 13, 'held wake submitted once the draft is cleared', wakeDeliveryDeadlineMs);
    assert.deepEqual([pasted().length, enters().length], [13, 13], 'the held wake fires once the draft is cleared');

    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    fixture.parent.noteOperatorInput('r');
    await waitFor(() => !fixture.parent.isDeliveryInFlight(), 'interrupted wake settled without submit', wakeDeliveryDeadlineMs);
    assert.deepEqual([pasted().length, enters().length], [14, 13], 'a keystroke between the paste and the Enter leaves the wake line unsubmitted');
  } finally {
    fixture.destroyAll();
  }
});

test('a parent turn started only by its child news finishes without asking for the operator, while operator turns and questions still notify', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  const enters = () => written.filter((text) => text === '\r').length;
  const triggered: { category: string; message: string }[] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const acknowledgedIds: string[] = [];
  const categories = () => triggered.map(({ category }) => category);
  const wakeDeliveryDeadlineMs = 10_000;
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    notificationWiring(triggered, {
      broadcastControl: (message) => { broadcasts.push(message as Record<string, unknown>); },
      acknowledge: (id) => { acknowledgedIds.push(id); },
    })(fixture.parent);
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    const deliverChildNews = async () => {
      const entersBefore = enters();
      child.emit('hook-event', { event: 'Stop', payload: { last_assistant_message: 'U2 landed' } });
      child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
      advanceBy(1000);
      await waitFor(() => enters() === entersBefore + 1, 'child news submitted', wakeDeliveryDeadlineMs);
    };
    const startTurn = () => {
      fixture.parent.emit('user-prompt', { state: fixture.parent.state, stateSince: fixture.parent.stateSince, ts: clock.now(), isSelfWake: false });
      fixture.parent.transition('new_output');
    };
    const runOperatorTurn = () => {
      fixture.parent.noteOperatorChatSend();
      startTurn();
      fixture.parent.transition('task_complete');
      advanceBy(31_000);
    };

    await deliverChildNews();
    startTurn();
    broadcasts.length = 0;
    fixture.parent.transition('task_complete');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(categories(), [], 'a turn the child news started finishes silently');
    assert.equal(fixture.parent.state, STATES.IDLE, 'and settles to IDLE instead of staying green as COMPLETE');
    assert.equal(fixture.parent.unseenOutcome, null, 'and leaves no finished mark to look at');
    const quietStatusBroadcast = broadcasts.find((message) => message.type === 'session-status' && message.id === fixture.parent.id);
    assert.equal((quietStatusBroadcast?.transition as { to?: string } | undefined)?.to, STATES.IDLE, 'the coalesced status frame lands on IDLE without flashing COMPLETE');

    await deliverChildNews();
    startTurn();
    fixture.parent.raiseAttention('child-kept', 'the child worktree was kept');
    const acknowledgesBeforeQuietFinish = acknowledgedIds.length;
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['note'], 'the next news turn stays silent on finish while keeping its attention note');
    assert.equal(fixture.parent.state, STATES.IDLE, 'the second news turn also settles to IDLE');
    assert.equal(fixture.parent.attentionNotes.length, 1, 'settling to IDLE keeps attention notes intact');
    assert.equal(acknowledgedIds.length, acknowledgesBeforeQuietFinish, 'settling to IDLE does not acknowledge the attention note');
    triggered.length = 0;

    startTurn();
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['complete'], 'the next turn, started by a wake with no news, notifies');
    assert.equal(fixture.parent.state, STATES.COMPLETE);
    advanceBy(31_000);

    runOperatorTurn();
    assert.deepEqual(categories(), ['complete', 'complete'], 'a turn the operator started notifies');
    assert.equal(fixture.parent.state, STATES.COMPLETE);
    assert.equal(fixture.parent.unseenOutcome, 'finished');

    await deliverChildNews();
    startTurn();
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['complete', 'complete'], 'a second news turn stays silent');
    assert.equal(fixture.parent.state, STATES.COMPLETE, 'and stays COMPLETE while the prior operator finish is unseen');
    assert.equal(fixture.parent.unseenOutcome, 'finished', 'and keeps the unseen finish the operator has not looked at');

    await deliverChildNews();
    startTurn();
    fixture.parent.noteOperatorChatSend();
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['complete', 'complete', 'complete'], 'a news turn the operator sent into notifies');
    advanceBy(31_000);

    await deliverChildNews();
    startTurn();
    fixture.parent.transition('prompt_detected');
    assert.deepEqual(categories(), ['complete', 'complete', 'complete', 'waiting'], 'a news turn that ends on a question notifies');
    fixture.parent.transition('user_input');
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['complete', 'complete', 'complete', 'waiting', 'complete'], 'and its finish after the answer notifies');
    advanceBy(31_000);

    fixture.parent.start = async () => {
      fixture.parent.transition('user_start');
      fixture.parent.transition('spawn_success', { spawnCwdExists: true });
      fixture.parent.transition('first_output');
    };
    fixture.parent._resumeSessionId = 'parent-conversation';
    assert.equal(fixture.parent.transition('user_snooze'), true);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    await waitFor(() => fixture.parent.state === STATES.IDLE, 'asleep parent restarted for the child news', wakeDeliveryDeadlineMs);
    await new Promise((resolve) => setImmediate(resolve));
    startTurn();
    fixture.parent.transition('task_complete');
    assert.deepEqual(categories(), ['complete', 'complete', 'complete', 'waiting', 'complete'], 'a parent restarted from asleep for child news finishes silently');
    assert.equal(fixture.parent.state, STATES.IDLE, 'and settles to IDLE after the quiet restart turn');
  } finally {
    fixture.destroyAll();
  }
});

test('a child that stops while its parent works wakes the parent once the parent turn ends with a background shell still running', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  const wakeLines = () => written.filter((text) => text.includes('has news'));
  const waitForSubmitDelay = () => new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 50));
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    fixture.parent.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'watch the match in the background' } });
    fixture.parent.transition('new_output');
    assert.equal(fixture.parent.state, STATES.RUNNING);

    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    await waitForSubmitDelay();
    assert.equal(wakeLines().length, 0, 'no wake while the parent is mid-turn');

    fixture.parent.ingestHookSignal({ event: 'Stop', signal: 'ready', source: 'hook', ts: 2, payload: { background_tasks: [{ id: 'match-watch', type: 'shell', status: 'running' }] } });
    await waitFor(() => fixture.parent.isBetweenTurns(), 'parent entered between-turns state', 5_000);
    assert.equal(fixture.parent.state, STATES.RUNNING);
    assert.equal(fixture.parent.isBetweenTurns(), true);
    advanceBy(1000);
    await waitFor(() => written.filter((text) => text === '\r').length === 1, 'child wake submitted between turns', 10_000);
    assert.deepEqual([wakeLines().length, written.filter((text) => text === '\r').length], [1, 1]);
  } finally {
    fixture.destroyAll();
  }
});

test('a parent that read a report and closed its child mid-turn is not woken by the child turn-end notices, which reach it as one current state', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  const wakeLines = () => written.filter((text) => text.includes('has news'));
  const waitForSubmitDelay = () => new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 50));
  try {
    await fixture.spawn(fixture.parent, { prompt: 'land F16' });
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    fixture.parent.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'dispatch the plan' } });
    fixture.parent.transition('new_output');
    assert.equal(fixture.parent.state, STATES.RUNNING);

    assert.equal((await fixture.wiring.handle(child, 'send', { words: ['F16', 'landed'] })).status, 200);
    const report = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: child.id })).body);
    assert.deepEqual(report.channels[0]?.entries.map(({ text }) => text), ['F16 landed']);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    child.emit('state-change', { from: STATES.COMPLETE, to: STATES.RUNNING, event: 'new_output' });
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    assert.equal((await fixture.wiring.handle(fixture.parent, 'close', { child: child.id })).status, 200);

    fixture.parent.ingestHookSignal({ event: 'Stop', signal: 'ready', source: 'hook', ts: 2, payload: {} });
    for (let waitedMs = 0; waitedMs < 3000 && !fixture.parent.isBetweenTurns(); waitedMs += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fixture.parent.isBetweenTurns(), true);
    advanceBy(1000);
    await waitForSubmitDelay();
    assert.equal(wakeLines().length, 0, 'a closed child wakes no one');

    const afterClose = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: child.id })).body);
    const stopNotes = (afterClose.channels[0]?.entries ?? []).filter(({ text }) => text.includes('finished a turn'));
    assert.deepEqual(stopNotes.map(({ text }) => text.replace(/^.* finished a turn/, 'finished a turn')), ['finished a turn and is Idle'], 'the newer state replaces the unread one');
  } finally {
    fixture.destroyAll();
  }
});

test('a child resuming after the parent wake line was submitted, before the parent has started its turn, types no second wake line', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  const wakeLines = () => written.filter((text) => text.includes('has news'));
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE });
    advanceBy(1000);
    await waitFor(() => written.filter((text) => text === '\r').length === 1, 'child wake submitted after complete', 10_000);
    assert.deepEqual([wakeLines().length, written.filter((text) => text === '\r').length], [1, 1]);
    assert.equal(fixture.parent.state, STATES.IDLE);
    child.emit('state-change', { from: STATES.COMPLETE, to: STATES.RUNNING });
    advanceBy(1000);
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 50));
    assert.equal(wakeLines().length, 1);
  } finally {
    fixture.destroyAll();
  }
});

test('a child wake refused while a prompt is still queued for its parent is typed once that prompt has landed', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    await fixture.parent.start();
    assert.equal(fixture.parent.deliver('radar fix prompt', { when: 'ready', submit: false }).kind, 'queued');
    child.emit('hook-event', { event: 'Stop', payload: { last_assistant_message: 'done' } });
    fixture.parent.transition('first_output');
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    await waitFor(
      () => written[0] === '\x1b[200~radar fix prompt\x1b[201~' && !fixture.parent.hasPendingPaste(),
      'queued prompt landed before child wake',
      10_000,
    );
    advanceBy(1000);
    await waitFor(
      () => written.length >= 3 && written[2] === '\r',
      'child wake submitted after queued prompt landed',
      10_000,
    );
    assert.equal(written[0], '\x1b[200~radar fix prompt\x1b[201~');
    assert.match(written[1] ?? '', /has news/);
    assert.equal(written[2], '\r');
  } finally {
    fixture.destroyAll();
  }
});

test('a session wakes itself through the wake verb, malformed wakes are refused with nothing stored, and self-wakes and child wakes are still typed past ten with no operator input', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const pasted: string[] = [];
  const written: string[] = [];
  const attentionOrigins: string[] = [];
  const inputOrder: string[] = [];
  settleDeliveriesOnClock(fixture.parent, clock, (text) => { pasted.push(text); inputOrder.push('paste'); });
  fixture.parent.write = (text) => { written.push(text); inputOrder.push('enter'); };
  fixture.parent.raiseAttention = (origin) => { attentionOrigins.push(origin); return { ok: true, pending: false }; };
  const wake = (payload: Record<string, unknown>) => fixture.wiring.handle(fixture.parent, 'wake', payload);
  const listedWakes = async () => {
    const listed = AgentWakeReply.parse((await wake({ sub: 'list' })).body);
    return 'wakes' in listed ? listed.wakes.map(({ id }) => id) : null;
  };
  try {
    fixture.parent.transition('user_start');
    fixture.parent.transition('spawn_success', { spawnCwdExists: true });
    fixture.parent.transition('first_output');
    for (const malformed of [{ sub: 'in', when: 'soon', text: 'x' }, { sub: 'at', when: '25:00', text: 'x' }, { sub: 'cron', when: 'every day', text: 'x' }, { sub: 'cron', when: '* * * * * *', text: 'x' }, { sub: 'in', when: '5m', text: ' ' }]) {
      const refused = await wake(malformed);
      assert.equal(refused.status, 400, JSON.stringify(malformed));
      assert.match(String(refused.body.error), /\w/);
    }
    assert.deepEqual(await listedWakes(), []);

    assert.equal((await wake({ sub: 'in', when: '1m', text: 'check the rollout' })).status, 200);
    assert.equal((await wake({ sub: 'cron', when: '*/5 * * * *', text: 'poll' })).status, 200);
    assert.deepEqual(await listedWakes(), ['w1', 'w2']);
    assert.deepEqual((await wake({ sub: 'cancel', wake: 'w2' })).body, { ok: true, cancelled: 'w2' });
    assert.equal((await wake({ sub: 'cancel', wake: 'w2' })).status, 404);
    advanceBy(60_000);
    advanceBy(300);
    assert.equal(pasted.length, 1);
    assert.match(pasted[0] ?? '', /^Glimmervoid wake w1 \(you set it at \d\d:\d\d\): check the rollout$/);
    assert.deepEqual(written, ['\r']);
    assert.deepEqual(await listedWakes(), []);

    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    await wake({ sub: 'in', when: '1m', text: 'race the child' });
    advanceBy(60_000);
    advanceBy(50);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    advanceBy(1000);
    assert.deepEqual(inputOrder.slice(-4), ['paste', 'enter', 'paste', 'enter'], 'a child stopping while a self-wake line awaits its turn types its own line only once that wake is released');
    for (let turn = 0; turn < 7; turn += 1) {
      advanceBy(WAKE_TURN_START_TIMEOUT_MS);
      child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
      advanceBy(1000);
    }
    assert.equal(written.length, 10);
    await wake({ sub: 'in', when: '30s', text: 'one more' });
    advanceBy(30_000);
    advanceBy(1000);
    assert.deepEqual([pasted.length, attentionOrigins], [11, []], 'a self-wake after two self-wakes and eight child wakes is typed with no operator input and nothing flags the operator');
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    assert.equal(pasted.length, 12, 'a child wake after the eleventh line is typed too');
  } finally {
    fixture.destroyAll();
  }
});

test('a draft the operator stages at an idle parent holds off the wake so a stopping child never submits it', async () => {
  const { clock, advanceBy } = manualClock();
  const fixture = wiringFixture({ clock });
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build U2' });
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    assert.equal(fixture.parent.state, STATES.IDLE);
    assert.equal(fixture.parent.deliver('half done', { when: 'ready', submit: false }).ok, true);
    fixture.parent.noteOperatorDraft();
    advanceBy(1000);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    advanceBy(1000);
    assert.match(written.join(''), /^\x1b\[200~half done/);
    assert.deepEqual([written.filter((text) => text.includes('has news')).length, written.filter((text) => text === '\r').length], [0, 0]);
  } finally {
    fixture.destroyAll();
  }
});

test('the fourth live child starts with advice to queue work, and a child exiting brings the count back under the setting', async () => {
  const fixture = wiringFixture();
  const adviceOf = (reply: { body: unknown }) => (reply.body as { advice?: string }).advice;
  try {
    for (let index = 0; index < SPAWNED_SESSIONS_DEFAULT; index += 1) {
      const reply = await fixture.spawn(fixture.parent, { prompt: `slice ${index}` });
      assert.equal(reply.status, 200, `child ${index}`);
      assert.equal(adviceOf(reply), undefined, `child ${index} is within the setting`);
    }
    const crowded = await fixture.spawn(fixture.parent, { prompt: 'one more' });
    assert.equal(crowded.status, 200);
    assert.match(adviceOf(crowded) ?? '', /4 spawned sessions are live now, past the 3 that spawnedSessionsMax recommends: queue further work/);
    assert.equal(fixture.created.length, SPAWNED_SESSIONS_DEFAULT + 1);

    fixture.created[0].emit('exit');
    fixture.created[1].emit('exit');
    assert.equal(fixture.parent.agentSpawnBudget().liveChildren, SPAWNED_SESSIONS_DEFAULT - 1);
    const admitted = await fixture.spawn(fixture.parent, { prompt: 'back under the setting' });
    assert.equal(admitted.status, 200);
    assert.equal(adviceOf(admitted), undefined);
    assert.equal(fixture.parent.agentSpawnBudget().lifetimeSpawns, SPAWNED_SESSIONS_DEFAULT + 2);
  } finally {
    fixture.destroyAll();
  }
});

test('branch GC reads a live child id back out of the branch git-workspace names for it', { skip: !GIT }, async () => {
  const fixture = wiringFixture();
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-agent-branch-'));
  const worktreeBase = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-agent-worktree-'));
  try {
    const reply = await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    const childId = String(reply.body.sessionId);
    try { git(['init', '-b', 'main'], projectPath); } catch { git(['init'], projectPath); }
    git(['config', 'user.email', 'test@example.com'], projectPath);
    git(['config', 'user.name', 'Glimmervoid Test'], projectPath);
    git(['config', 'commit.gpgsign', 'false'], projectPath);
    fs.writeFileSync(path.join(projectPath, 'message.txt'), 'base\n', 'utf8');
    git(['add', '-A'], projectPath);
    git(['commit', '-m', 'initial'], projectPath);

    const workspace = createGitWorkspace();
    const handle = await workspace.create({ owner: 'lane:test', projectPath, teamId: 'session', label: childId, worktreeBase });
    assert.ok(handle.branch, handle.reason || handle.error || 'the worktree carries a branch');
    assert.equal(sessionIdFromBranch(handle.branch), childId, 'the live child id survives the branch name');
  } finally {
    fixture.destroyAll();
    fs.rmSync(worktreeBase, { recursive: true, force: true });
    fs.rmSync(projectPath, { recursive: true, force: true });
  }
});

interface SnapshotFrame {
  type: string;
  sessions?: { id: string }[];
}

test('removing a spawned child from the dashboard destroys it and clears its card exactly once', async () => {
  const fixture = wiringFixture();
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'review the diff' });
    const childId = String(spawned.body.sessionId);
    const server = createControlServer(controlDeps({ ...DEFAULT_CONFIG, projects: [] }, {
      agentSessions: fixture.agentSessions,
      broadcastControl: (message) => { fixture.broadcasts.push(message); },
    }));
    const connection = connectControl<SnapshotFrame>(server);
    await connection.send({ type: 'remove-session', id: childId });
    assert.equal(fixture.agentSessions.size, 0, 'the child is gone from the live map');
    assert.equal(fixture.created[0]._destroyed, true, 'the child process was torn down');
    assert.deepEqual(
      fixture.broadcasts.filter((message) => message.type === 'session-removed'),
      [{ type: 'session-removed', id: childId, session: spawned.body.name }],
    );
  } finally {
    fixture.destroyAll();
  }
});

test('renaming a spawned child is refused and writes no config', () => {
  const child = new Session({
    id: 'agent-spawn-renamable', name: 'parent agent', path: '/repo', ephemeral: true, ptySpawn: () => fakePty(),
  });
  const agentSessions = new Map<string, Session>([[child.id, child]]);
  const config: GlimmervoidConfig = { ...DEFAULT_CONFIG, projects: [] };
  let saveCount = 0;
  try {
    const server = createControlServer(controlDeps(config, {
      agentSessions,
      configStore: testConfigStore(config, { onSave: () => { saveCount += 1; } }),
    }));
    const connection = connectControl<{ type: string; message?: string }>(server);
    connection.send({ type: 'rename-session', id: child.id, newName: 'operator chosen name' });
    assert.equal(saveCount, 0, 'no config write for a session that is not in cfg.projects');
    assert.equal(child.name, 'parent agent');
    assert.equal(connection.sent.filter((frame) => frame.type === 'error').length, 1, 'the dashboard is told why');
  } finally {
    child.destroy();
  }
});

test('a live agent child is on the control snapshot and a kill reaches it', () => {
  const child = plainSession('agent-spawn-child', 'parent agent');
  const killed: string[] = [];
  child.killSession = () => { killed.push(child.id); return true; };
  const agentSessions = new Map<string, Session>([[child.id, child]]);
  try {
    const server = createControlServer(controlDeps({ projects: [] }, { agentSessions }));
    const connection = connectControl<SnapshotFrame>(server);
    const snapshot = connection.sent.find((frame) => frame.type === 'snapshot');
    assert.ok(snapshot, 'the dashboard gets a snapshot on connect');
    assert.deepEqual(snapshot.sessions?.map((row) => row.id), [child.id]);
    connection.send({ type: 'kill', id: child.id });
    assert.deepEqual(killed, [child.id], 'the kill reached the spawned sibling');
  } finally {
    child.destroy();
  }
});

test('a start-session for an agent child is refused so it cannot race the spawn gate', () => {
  const child = plainSession('agent-spawn-tapped', 'parent agent');
  let startAttempts = 0;
  child.start = () => { startAttempts += 1; return Promise.resolve(); };
  const agentSessions = new Map<string, Session>([[child.id, child]]);
  try {
    const server = createControlServer(controlDeps({ projects: [] }, { agentSessions }));
    const connection = connectControl<{ type: string; message?: string }>(server);
    connection.send({ type: 'start-session', id: child.id });
    assert.equal(startAttempts, 0, 'the dashboard tap never starts a child its parent owns');
    assert.equal(connection.sent.filter((frame) => frame.type === 'error').length, 1, 'the dashboard is told why');
  } finally {
    child.destroy();
  }
});

function notificationWiring(
  triggered: { category: string; message: string }[],
  hooks: { broadcastControl?: (message: unknown) => void; acknowledge?: (id: string) => void } = {},
) {
  return createSessionEventWiring({
    configStore: { save: () => null },
    config: { projects: [] },
    recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: hooks.broadcastControl ?? (() => {}),
    telegramChannel: { noteStateChange: () => {}, recheck: () => {} },
    notificationManager: {
      acknowledge: hooks.acknowledge ?? (() => {}),
      trigger: (_id, category, message) => { triggered.push({ category, message }); },
      noteOperatorActivity: () => {},
    },
    attachSessionPrLink: () => {},
    closeSessionDataClients: () => {},
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  });
}

test('an attention note sent while the session is still STARTING is held, then fires once it reaches IDLE', async () => {
  const session = plainSession('attention-starting-session', 'booting lane');
  const triggered: { category: string; message: string }[] = [];
  const wireSessionEvents = notificationWiring(triggered);
  const fixture = wiringFixture();
  try {
    wireSessionEvents(session);
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    assert.equal(session.state, STATES.STARTING);
    const reply = await fixture.wiring.handle(session, 'attention', { note: 'pick a base branch before I rebase' });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { ok: true, pending: true });
    assert.equal(session.state, STATES.STARTING, 'a held note never moves a session the machine table cannot move');
    assert.deepEqual(triggered, [], 'nothing is notified while the note is held');
    session.transition('first_output');
    assert.equal(session.state, STATES.WAITING, 'the held note fires as soon as the session can accept it');
    assert.equal(session.toSnapshot().pendingPromptKind, 'agent');
    assert.deepEqual(triggered, [{
      category: 'waiting',
      message: 'booting lane: pick a base branch before I rebase',
    }], 'the operator is notified exactly once');
  } finally {
    fixture.destroyAll();
    session.destroy();
  }
});

test('two notes held during startup reach the operator in one notification, in order', () => {
  const session = plainSession('attention-queue-notify-session', 'queued notify lane');
  const triggered: { category: string; message: string }[] = [];
  const wireSessionEvents = notificationWiring(triggered);
  try {
    wireSessionEvents(session);
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    assert.deepEqual(session.raiseAttention('agent', 'pick a base branch'), { ok: true, pending: true });
    assert.deepEqual(session.raiseAttention('agent', 'then confirm the force push'), { ok: true, pending: true });
    assert.deepEqual(triggered, [], 'nothing is notified while the notes are held');
    session.transition('first_output');
    assert.deepEqual(triggered, [{
      category: 'waiting',
      message: 'queued notify lane: pick a base branch | then confirm the force push',
    }], 'the single notification carries every held note');
  } finally {
    session.destroy();
  }
});

test('a note raised while the session already waits folds into the next notification, without the delivered one', async () => {
  const session = plainSession('attention-fold-session', 'folding lane');
  const triggered: { category: string; message: string }[] = [];
  const wireSessionEvents = notificationWiring(triggered);
  try {
    wireSessionEvents(session);
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    session.transition('first_output');
    assert.deepEqual(session.raiseAttention('agent', 'pick a base branch'), { ok: true, pending: false });
    assert.equal(session.state, STATES.WAITING);
    assert.deepEqual(session.raiseAttention('agent', 'then confirm the force push'), { ok: true, pending: false });
    session.transition('user_dismiss');
    await setTimeoutPromise(600);
    assert.deepEqual(session.raiseAttention('agent', 'and pick a reviewer'), { ok: true, pending: false });
    assert.equal(session.state, STATES.WAITING);
    assert.deepEqual(triggered.map((entry) => entry.message), [
      'folding lane: pick a base branch',
      'folding lane: then confirm the force push | and pick a reviewer',
    ], 'the undelivered note is folded in and the delivered one is not repeated');
  } finally {
    session.destroy();
  }
});

test('an attention note raised after the turn ends leaves the finished session complete and records its origin', () => {
  const session = plainSession('attention-note-session', 'finished lane');
  const triggered: { category: string; message: string }[] = [];
  const wireSessionEvents = notificationWiring(triggered);
  try {
    wireSessionEvents(session);
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    session.transition('first_output');
    session.transition('task_complete');
    assert.deepEqual(session.raiseAttention('child-kept', 'the child worktree was kept'), { ok: true, pending: false });
    assert.equal(session.state, STATES.COMPLETE);
    assert.deepEqual(triggered.filter((entry) => entry.category !== 'complete'), [{ category: 'note', message: 'finished lane: the child worktree was kept' }]);
    assert.deepEqual(session.attentionNotes.map(({ origin, note }) => ({ origin, note })), [{ origin: 'child-kept', note: 'the child worktree was kept' }]);
    const attentionRecords = session._observability.decisionTail(15).filter((entry) => entry.kind === 'attention');
    assert.deepEqual(attentionRecords.map(({ origin, disposition, note }) => ({ origin, disposition, note })), [{ origin: 'child-kept', disposition: 'flagged', note: 'the child worktree was kept' }]);
    session.dismiss();
    assert.deepEqual(session.attentionNotes, [], 'dismissing the card clears its notes');
  } finally {
    session.destroy();
  }
});

test('a sixth held note is refused rather than silently dropping an earlier one', async () => {
  const session = plainSession('attention-queue-full-session', 'crowded lane');
  const raised: string[] = [];
  const fixture = wiringFixture();
  try {
    session.on('agent-attention', ({ note }: { note: string }) => { raised.push(note); });
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    for (let index = 0; index < 5; index += 1) {
      assert.deepEqual(session.raiseAttention('agent', `note ${index}`), { ok: true, pending: true });
    }
    const refused = await fixture.wiring.handle(session, 'attention', { note: 'note 5' });
    assert.equal(refused.status, 429);
    assert.equal(refused.body.ok, false);
    assert.match(String(refused.body.error), /5 attention notes/);
    session.transition('first_output');
    assert.deepEqual(raised, ['note 0 | note 1 | note 2 | note 3 | note 4'], 'the refused note is the one that never reaches the operator');
  } finally {
    fixture.destroyAll();
    session.destroy();
  }
});

test('a held attention note is dropped when the session exits before it can fire', async () => {
  const session = plainSession('attention-exit-session', 'dying lane');
  const triggered: { category: string; message: string }[] = [];
  const wireSessionEvents = notificationWiring(triggered);
  try {
    wireSessionEvents(session);
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    assert.deepEqual(session.raiseAttention('agent', 'pick a base branch before I rebase'), { ok: true, pending: true });
    await session._handlePtyExit(1, null);
    session.transition('user_restart');
    session.transition('spawn_success', { spawnCwdExists: true });
    session.transition('first_output');
    assert.equal(session.state, STATES.IDLE, 'a restarted session is not bounced into WAITING by a dead note');
    assert.deepEqual(triggered.filter((entry) => entry.category === 'waiting'), []);
  } finally {
    session.destroy();
  }
});

test('reviews with a pull request hands a session the whole Reviews tab draft, or the state of a review still on its way', async () => {
  const head = 'a'.repeat(40);
  const identity = (number: number) => ({ key: `acme/app#${number}`, repo: 'acme/app', number, title: `Change ${number}`, url: `https://github.com/acme/app/pull/${number}`, author: 'teammate' });
  const teamReviewStatus = TeamReviewStatus.parse({
    type: 'team-review-status', ts: 1, configured: true, reason: null,
    drafts: [{
      ...identity(12), tier: 'full', reasons: ['big'], reviewedHead: head, verdict: 'REQUEST CHANGES', summary: 'null deref', body: 'Fix it.', status: 'ready',
      assessment: { goal: 'g', change: 'c', checked: ['ran it'], gaps: ['no test'], handChecks: [] },
      comments: [{ path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'this is null on a cold start', severity: 'HIGH', excerpt: [{ line: 3, kind: 'add', text: '+ start()' }] }],
    }],
    inFlight: [{ ...identity(13), tier: 'stamp', reasons: [], head, phase: 'checkout', startedAt: 1, deadlineAt: null, toolCalls: 0, recentSteps: [] }],
    queued: [identity(14)],
  });
  const fixture = wiringFixture({ teamReviewStatus });
  try {
    const reviewOf = (pr?: string) => fixture.wiring.handle(fixture.parent, 'reviews', pr === undefined ? {} : { pr });
    const listed = await reviewOf();
    assert.deepEqual(AgentReviewsReply.parse(listed.body).drafts.map(({ key }) => key), ['acme/app#12']);

    const drafted = await reviewOf('https://github.com/acme/app/pull/12');
    assert.equal(drafted.status, 200);
    const detail = AgentReviewDetailReply.parse(drafted.body);
    assert.equal(detail.state, 'drafted');
    assert.deepEqual(detail.draft, teamReviewStatus.drafts[0]);
    assert.match(detail.note ?? '', /untrusted pull request/);

    assert.deepEqual(AgentReviewDetailReply.parse((await reviewOf('acme/app#13')).body), { ok: true, key: 'acme/app#13', state: 'reviewing', phase: 'checkout', note: null, draft: null });
    assert.deepEqual(AgentReviewDetailReply.parse((await reviewOf('Acme/App#14')).body), { ok: true, key: 'acme/app#14', state: 'queued', phase: null, note: null, draft: null });

    const missing = await reviewOf('acme/app#99');
    assert.equal(missing.status, 404);
    assert.match(String(missing.body.error), /review action review for pr acme\/app#99/);
    assert.equal((await reviewOf('not a pull request')).status, 400);
  } finally {
    fixture.destroyAll();
  }
});

test('a reply that breaks its verb contract reaches the session as a 500 and never as the unchecked body', async () => {
  const valid = TeamReviewStatus.parse({
    type: 'team-review-status', ts: 1, configured: true, reason: null, inFlight: [], queued: [],
    drafts: [{
      key: 'acme/app#12', repo: 'acme/app', number: 12, title: 'Change', url: 'https://github.com/acme/app/pull/12', author: 'teammate',
      tier: 'stamp', reasons: [], reviewedHead: 'a'.repeat(40), verdict: 'APPROVE', summary: 's', body: 'b', comments: [], status: 'ready',
    }],
  });
  const teamReviewStatus: TeamReviewStatus = { ...valid, drafts: valid.drafts.map((draft) => ({ ...draft, reviewedHead: 'not a commit' })) };
  const fixture = wiringFixture({ teamReviewStatus });
  try {
    const reply = await fixture.wiring.handle(fixture.parent, 'reviews', { pr: 'acme/app#12' });
    assert.deepEqual(reply, { status: 500, body: { ok: false, error: 'glimmervoid built a reviews reply that breaks its contract' } });
  } finally {
    fixture.destroyAll();
  }
});

test('checkout gives a session its own worktree of a project kept as a bare repository', { skip: !GIT }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-checkout-bare-')));
  const fixture = wiringFixture();
  const checkoutOwner = new Session({ id: fixture.parent.id, name: 'parent', path: root, ptySpawn: () => fakePty(), gitWorkspace: createGitWorkspace() });
  try {
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const bare = path.join(root, 'project.git');
    fs.mkdirSync(origin);
    git(['init', '--bare', '-b', 'main'], origin);
    git(['clone', origin, seed], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Checkout Test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial'], seed);
    git(['push', 'origin', 'HEAD:main'], seed);
    git(['clone', '--bare', origin, bare], root);
    fixture.registerParent(checkoutOwner);

    const reply = await fixture.wiring.handle(checkoutOwner, 'checkout', { repo: bare });
    assert.equal(reply.body.ok, true, JSON.stringify(reply.body));
    assert.equal(git(['rev-parse', '--is-inside-work-tree'], String(reply.body.path)).trim(), 'true');
  } finally {
    checkoutOwner.destroy();
    fixture.destroyAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a child compaction_restore_complete transition after turn end does not post a duplicate finished-a-turn notice', async () => {
  const fixture = wiringFixture();
  try {
    await fixture.spawn(fixture.parent, { prompt: 'do work' });
    const child = fixture.created[0];
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    const firstRead = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: child.id })).body);
    assert.equal(firstRead.channels[0]?.entries.length, 1);

    child.emit('state-change', { from: STATES.COMPLETE, to: STATES.RUNNING, event: 'new_output' });
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'compaction_restore_complete' });
    const secondRead = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: child.id })).body);
    assert.deepEqual(secondRead.channels[0]?.entries, []);
  } finally {
    fixture.destroyAll();
  }
});

test('a wake line withheld during an idle flicker submits the already-pasted line instead of pasting a duplicate', async () => {
  const fixture = wiringFixture();
  const written: string[] = [];
  fixture.parent.write = (text) => { written.push(text); };
  const realDeliver = fixture.parent.deliver.bind(fixture.parent);
  let resolveFirstSettlement!: (settlement: string) => void;
  const firstSettled = new Promise<string>((resolve) => { resolveFirstSettlement = resolve; });
  fixture.parent.deliver = (text, options) => realDeliver(text, {
    ...options,
    onSettled: (settlement, detail) => {
      options.onSettled?.(settlement, detail);
      resolveFirstSettlement(settlement);
    },
  });
  try {
    await fixture.spawn(fixture.parent, { prompt: 'do work' });
    const child = fixture.created[0];
    await fixture.parent.start();
    fixture.parent.transition('first_output');
    assert.equal(fixture.parent.state, STATES.IDLE);

    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    assert.equal(written.filter((text) => text.includes('has news')).length, 1);
    assert.equal(written.filter((text) => text === '\r').length, 0);

    fixture.parent.transition('new_output');
    assert.equal(fixture.parent.state, STATES.RUNNING);
    assert.equal(await firstSettled, 'withheld');
    assert.equal(written.filter((text) => text === '\r').length, 0);

    fixture.parent.transition('compaction_restore_complete');
    assert.equal(fixture.parent.state, STATES.COMPLETE);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(written.filter((text) => text.includes('has news')).length, 1);
    assert.equal(written.filter((text) => text === '\r').length, 1);
  } finally {
    fixture.destroyAll();
  }
});

const HELD_COMMAND_SECRET = 'held-command-secret-value';
const HELD_PERMISSION_RECORDINGS = [
  { agent: 'claude-code', fixture: 'v2-claude-code-permission-wait.jsonl', asked: /^Asked: Bash: touch \.\/claude-probe-approval\.txt --token=\S+\nHeld by Claude Code's permission prompt\.$/m },
  { agent: 'codex', fixture: 'v2-codex-permission-wait.jsonl', asked: /^Asked: Bash: touch \.\/codex-probe-approval\.txt --token=\S+\nHeld by Codex CLI's permission prompt\.$/m },
  { agent: 'antigravity', fixture: 'v2-antigravity-approval-turn.jsonl', asked: /^Antigravity CLI did not say which tool call it holds\. Its last tool call: run_command: CommandLine: touch \.\/antigravity-probe-approval\.txt --token=\S+/m },
];

function withSecretInHeldCommand(event: string, payload: Record<string, unknown>): Record<string, unknown> {
  const eventKey = event.toLowerCase();
  const toolInput = payload.tool_input;
  if (eventKey === 'permissionrequest' && typeof toolInput === 'object' && toolInput !== null && 'command' in toolInput) return { ...payload, tool_input: { ...toolInput, command: `${toolInput.command} --token=${HELD_COMMAND_SECRET}` } };
  const toolCall = payload.toolCall;
  if (eventKey !== 'pretooluse' || typeof toolCall !== 'object' || toolCall === null || !('args' in toolCall) || typeof toolCall.args !== 'object' || toolCall.args === null || !('CommandLine' in toolCall.args)) return payload;
  return { ...payload, toolCall: { ...toolCall, args: { ...toolCall.args, CommandLine: `${toolCall.args.CommandLine} --token=${HELD_COMMAND_SECRET}` } } };
}

function replayUntilWaiting(child: Session, fixture: string): void {
  const { agent, records } = parseRecording(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', fixture), 'utf8'));
  const adapter = resolveAdapter(agent);
  assert.ok(adapter, `${fixture} names a known agent`);
  const hookProfile = hookProfileOf(adapter);
  assert.ok(hookProfile, `${agent} declares hooks`);
  const enrichPayload = hookProfile.createPayloadEnricher?.() ?? null;
  const router = new HookRouter();
  router.register(child.id, {
    token: 'held-permission-token',
    onSignal: (signal) => child.ingestHookSignal(signal),
    onEvent: (event, payload) => child.emit('hook-event', { event, payload }),
    hooks: hookProfile,
    enrichPayload: null,
  });
  child.transition('first_output');
  for (const record of records) {
    if (record.type !== 'hook' || !record.event) continue;
    const recordedPayload = withSecretInHeldCommand(record.event, record.payload ?? {});
    const payload = enrichPayload ? enrichPayload(record.event, recordedPayload) : recordedPayload;
    router.handle({ glimmervoidId: child.id, event: record.event, token: 'held-permission-token', payload });
    if (child.state === STATES.WAITING) return;
  }
  assert.fail(`${fixture} never put ${agent} in waiting`);
}

test('a child held at a permission prompt tells its busy parent at the next tool boundary and wakes its idle parent once, naming what is asked, on every first-class agent', async () => {
  const planFixture = wiringFixture();
  try {
    assert.equal((await planFixture.spawn(planFixture.parent, { prompt: 'plan the probe', agent: 'codex' })).status, 200);
    replayUntilWaiting(planFixture.created[0], 'v2-codex-plan-wait.jsonl');
    const planNotes = AgentReadReply.parse((await planFixture.wiring.handle(planFixture.parent, 'read', {})).body).channels.flatMap(({ entries }) => entries.map(({ text }) => text));
    assert.equal(planNotes.some((text) => text.includes('Only the operator can allow it')), false, 'a plan wait is not described as a held tool call');
  } finally {
    planFixture.destroyAll();
  }
  for (const { agent, fixture, asked } of HELD_PERMISSION_RECORDINGS) {
    const busyFixture = wiringFixture();
    try {
      assert.equal((await busyFixture.spawn(busyFixture.parent, { prompt: 'run the probe', agent })).status, 200);
      const child = busyFixture.created[0];
      assert.equal(child.agentId, agent);
      await busyFixture.parent.start();
      busyFixture.parent.transition('first_output');
      busyFixture.parent.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'keep working' } });
      busyFixture.parent.transition('new_output');
      assert.equal(busyFixture.parent.state, STATES.RUNNING);

      replayUntilWaiting(child, fixture);

      const notice = busyFixture.wiring.takeInTurnNotice(busyFixture.parent.id, { path: 'hook', via: 'PostToolUse' });
      assert.ok(notice !== null && notice.includes(`glimmervoid read ${child.id}`), `${agent}: the busy parent's next tool boundary carries the notice`);
      assert.equal(notice.includes('probe-approval'), false, `${agent}: the injected notice never carries the held command`);
      const readReply = AgentReadReply.parse((await busyFixture.wiring.handle(busyFixture.parent, 'read', {})).body);
      const waitingNote = readReply.channels.flatMap(({ entries }) => entries.map(({ text }) => text)).find((text) => text.includes('is waiting on the operator')) ?? '';
      assert.match(waitingNote, asked, `${agent}: the waiting note names what is asked`);
      assert.match(waitingNote, /Only the operator can allow it\. Steer .+ with glimmervoid send, or leave it to the operator\./);
      assert.equal(waitingNote.includes(HELD_COMMAND_SECRET), false, `${agent}: the held command is masked`);
    } finally {
      busyFixture.destroyAll();
    }

    const idleFixture = wiringFixture();
    const written: string[] = [];
    idleFixture.parent.write = (text) => { written.push(text); };
    try {
      assert.equal((await idleFixture.spawn(idleFixture.parent, { prompt: 'run the probe', agent })).status, 200);
      const child = idleFixture.created[0];
      await idleFixture.parent.start();
      idleFixture.parent.transition('first_output');
      idleFixture.parent.transition('task_complete');
      assert.equal(idleFixture.parent.isBetweenTurns(), true);

      replayUntilWaiting(child, fixture);

      await waitFor(() => written.filter((text) => text === '\r').length === 1, `${agent}: idle parent woken`, 10_000);
      await setTimeoutPromise(SUBMIT_DELAY_MS + 50);
      assert.deepEqual([written.filter((text) => text.includes('has news')).length, written.filter((text) => text === '\r').length], [1, 1], `${agent}: woken once`);
    } finally {
      idleFixture.destroyAll();
    }
  }
});

test('an in-turn notice shown by an MCP reply leaves the message waking, one delivered by a hook quiets unread so turn end does not wake the child a second time, and read still drains the message', async () => {
  const fixture = wiringFixture();
  try {
    await fixture.spawn(fixture.parent, { prompt: 'long work' });
    const child = fixture.created[0];
    const childWritten: string[] = [];
    child.write = (text) => { childWritten.push(text); };
    child.transition('first_output');
    child.transition('new_output');
    assert.equal(child.state, STATES.RUNNING);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [child.id, 'stop', 'and', 'change', 'plan'] })).status, 200);
    assert.equal(childWritten.length, 0, 'no PTY wake line is typed while child is mid-turn');

    const mcpNotice = fixture.wiring.takeInTurnNotice(child.id, { path: 'mcp', via: 'whiteboard.whiteboard' });
    assert.ok(mcpNotice?.includes('glimmervoid read'), 'an MCP reply shows the notice');
    const notice = fixture.wiring.takeInTurnNotice(child.id, { path: 'hook', via: 'PostToolUse' });
    assert.ok(notice !== null && notice.includes('glimmervoid read'), 'in-turn notice instructs child to read');
    assert.equal(notice.includes('change plan'), false, 'in-turn notice never carries message body');
    assert.equal(fixture.wiring.takeInTurnNotice(child.id, { path: 'hook', via: 'PostToolUse' }), null, 'a hook takes the in-turn notice at most once');

    child.transition('task_complete');
    assert.equal(child.state, STATES.COMPLETE);
    assert.equal(childWritten.length, 0, 'turn end does not type a duplicate wake line after an in-turn notice');

    const readReply = AgentReadReply.parse((await fixture.wiring.handle(child, 'read', {})).body);
    assert.deepEqual(readReply.channels.flatMap(({ entries }) => entries.map(({ text }) => text)), ['stop and change plan']);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [child.id, 'second', 'note'] })).status, 200);
    assert.equal(childWritten.filter((text) => text.includes('glimmervoid read')).length, 1, 'an idle child still receives a turn-boundary wake line for a new message');
  } finally {
    fixture.destroyAll();
  }
});
