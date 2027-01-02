import './helpers/isolate-home.ts';
import { createConversationOwnership } from '../session/core/conversation-ownership.ts';
import { unreadNoticeFlagPath } from '../detection/settings-injector.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchArgsFor } from '../shared/agent-models-core.ts';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createFileClaims } from '../server/file-claims.ts';
import { AgentClaimReply } from '../shared/contracts/file-claims.ts';
import type { AgentApiWiringOptions } from '../server/agent-api/agent-api-context.ts';
import { createReviewWiring } from '../server/review/review-wiring.ts';
import { ensureSessionTempFolder } from '../server/session-temp/session-temp.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createMemoryAdmission, createSpawnGate } from '../server/spawn-gate.ts';
import { clock as globalClock } from '../shared/clock.ts';
import { memoryReserveBytes } from '../server/core/memory-admission-core.ts';
import { sessionIdFromBranch } from '../server/core/branch-gc-core.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { createVerificationWiring } from '../server/verification/verification-wiring.ts';
import { describePushLanding, parseAgentVerb, REFUSAL_REASON } from '../server/core/agent-api-core.ts';
import { SPAWNED_SESSIONS_DEFAULT } from '../shared/settings-ranges.ts';
import { AGENT_API_VERBS, AGENT_REPLY_SCHEMAS, STILL_RUNNING_VERBS, AgentLimitsReply, AgentReadReply } from '../shared/contracts/session.ts';
import { AgentSecretsEnvReply } from '../shared/contracts/secrets.ts';
import { AgentWakeReply } from '../shared/contracts/wakes.ts';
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
import claudeCode from '../session/adapters/claude-code.ts';
import type { AgentAccount, AgentAccountStatus } from '../shared/contracts/agent-accounts.ts';
import { createUsageWiring } from '../server/usage/usage-wiring.ts';
import { JoinedSessions } from '../server/session/joined-sessions.ts';
import { AgentAccountsReply } from '../shared/contracts/agent-account-limits.ts';
import type { AccountReadings } from '../server/core/account-limits-core.ts';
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
import { hookProfileOf, isKnownAgentId, resolveAdapter } from '../session/adapters/index.ts';
import { installApprovedAgentPack } from './helpers/approved-agent-pack.ts';

const SESSION_ID = 'agent-api-session';
const STAND_IN_AGENT_ID = 'stand-in';
const GIT = hasGit();

interface BootedBackend {
  tmpDir: string;
  server: Server;
  backend: Backend;
  base: string;
  token: string;
  removeAgentPack: () => void;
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
    secrets: { byProject: { [projectDir]: { RUN_TOKEN: { isAllowed: true }, UNWRITTEN_TOKEN: { isAllowed: true }, DENIED_TOKEN: { isAllowed: false } } } },
  }, null, 2), 'utf8');
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  const removeAgentPack = await installApprovedAgentPack('stand-in-agent', { id: STAND_IN_AGENT_ID, label: 'Stand-in', command: 'node', args: ['-e', 'setInterval(() => {}, 1000)'] });

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);

  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the boot loop created the configured session');
  session._hooks.inject();
  const token = session.agentToken;
  assert.ok(token, 'the session was minted an agent token');
  await waitFor(() => isKnownAgentId(STAND_IN_AGENT_ID), 'the approved stand-in agent pack registered', 5000);

  return { removeAgentPack, tmpDir, server, backend, base: await agentIngressBase(backend), token };
}

async function teardown(context: BootedBackend | null): Promise<void> {
  if (!context) return;
  await settleBackendShutdown(context.backend);
  context.server.closeAllConnections();
  await closeServer(context.server);
  fs.rmSync(context.tmpDir, { recursive: true, force: true });
  context.removeAgentPack();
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

test('the agent endpoint refuses implicit keys and project approvals not requested in this session', async () => {
  const { base, token } = enabledBackend();
  for (const verb of ['secrets', 'command-secrets']) {
    assert.equal((await post(base, verb, {}, token)).status, 400);
    const response = await post(base, verb, { only: ['RUN_TOKEN'] }, token);
    assert.equal(response.status, 200);
    const reply = AgentSecretsEnvReply.parse(await response.json());
    assert.deepEqual(reply.valuesByName, {});
    assert.notEqual(reply.commandStatus, 'delivered');
  }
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
  assert.deepEqual(Object.keys(row).sort(), ['agent', 'ephemeral', 'id', 'name', 'repo', 'state']);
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
  const response = await post(base, 'attention', { note: 'the operator must choose a base branch' }, token);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, pending: false });
  assert.equal(session.state, 'WAITING');
  assert.equal(session.toSnapshot().pendingPromptKind, 'agent');
});

interface WiringFixtureOptions {
  parentSkipsPermissions?: boolean;
  spawnFails?: boolean;
  makeSessionThrowsFirst?: boolean;
  laneSessions?: Session[];
  holdSpawnGate?: boolean;
  headroomBytes?: number;
  holdFirstHeadroomRead?: boolean;
  memorySleep?: (ms: number) => Promise<void>;
  clock?: ManualClock;
  childGitWorkspace?: SessionOptions['gitWorkspace'];
  reviewComments?: AgentApiWiringOptions['reviewComments'];
  verification?: AgentApiWiringOptions['verification'];
  onBroadcastControl?: (message: Record<string, unknown>) => void;
  budgetHoldReason?: () => string | null;
  agentAccounts?: AgentAccount[];
  agentAccountDefaults?: Record<string, string>;
  agentLocalAccountLabels?: Record<string, string>;
  parentAccountId?: string;
  readAccounts?: () => AccountReadings;
  logger?: AgentApiWiringOptions['logger'];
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

function operatorStateReading(readAccounts: (() => AccountReadings) | undefined): AgentApiWiringOptions['operatorState'] {
  if (readAccounts === undefined) return null;
  return { readAccounts, myPrsStatus: () => null, readSettings: () => ({ ok: false, error: 'not in this fixture' }), readPacks: async () => ({ text: '', hasProblem: false }), previewPackPage: async () => ({ ok: false, error: 'not in this fixture' }) };
}

function makeBroadcastSink(broadcasts: Record<string, unknown>[], onBroadcastControl?: (message: Record<string, unknown>) => void) {
  return (message: Record<string, unknown>) => {
    broadcasts.push(message);
    onBroadcastControl?.(message);
  };
}

function makeFixtureMemoryAdmission(config: GlimmervoidConfig, getHeadroomBytes: () => number, holdFirstHeadroomRead: boolean, heldHeadroomReads: (() => void)[], sleep?: (ms: number) => Promise<void>) {
  let headroomReadCount = 0;
  return createMemoryAdmission({
    readHeadroom: () => {
      headroomReadCount += 1;
      const reading = { ok: true as const, headroomBytes: getHeadroomBytes() };
      if (!holdFirstHeadroomRead || headroomReadCount > 1) return Promise.resolve(reading);
      return new Promise((resolve) => { heldHeadroomReads.push(() => resolve(reading)); });
    },
    reserveBytesFor: (kind) => memoryReserveBytes(config, kind),
    ...(sleep ? { sleep } : {}),
    warn: () => {},
  });
}

function buildFixtureConfig({
  agentAccounts = [], agentAccountDefaults = {}, agentLocalAccountLabels,
}: Pick<WiringFixtureOptions, 'agentAccounts' | 'agentAccountDefaults' | 'agentLocalAccountLabels'>): GlimmervoidConfig {
  return { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [], agentAccounts, agentAccountDefaults, ...(agentLocalAccountLabels ? { agentLocalAccountLabels } : {}) };
}

function wiringFixture(options: WiringFixtureOptions = {}) {
  const {
    parentSkipsPermissions = true, spawnFails = false, makeSessionThrowsFirst = false, laneSessions = [],
    holdSpawnGate = false, headroomBytes = 64 * 1024 * 1024 * 1024, holdFirstHeadroomRead = false, memorySleep,
    clock, childGitWorkspace, reviewComments, verification, onBroadcastControl, budgetHoldReason = () => null,
    parentAccountId, readAccounts, logger,
  } = options;
  let currentHeadroomBytes = headroomBytes;
  const setHeadroomBytes = (bytes: number) => { currentHeadroomBytes = bytes; };
  const config = buildFixtureConfig(options);
  const parentAccount = (options.agentAccounts ?? []).find((account) => account.id === parentAccountId);
  const agentSessions = new Map<string, Session>();
  const parent = new Session({
    id: 'parent',
    name: 'parent',
    path: process.cwd(),
    dangerouslySkipPermissions: parentSkipsPermissions,
    ptySpawn: () => fakePty(),
    ...(parentAccount ? { resolveAccountHome: () => ({ kind: 'account' as const, account: parentAccount }) } : {}),
  });
  const created: Session[] = [];
  const childProjects: ProjectEntry[] = [];
  const wired: Session[] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const heldGateTasks: (() => void)[] = [];
  const heldHeadroomReads: (() => void)[] = [];
  const memoryAdmission = makeFixtureMemoryAdmission(config, () => currentHeadroomBytes, holdFirstHeadroomRead, heldHeadroomReads, memorySleep);
  let makeSessionCalls = 0;
  const makeSession = (project: ProjectEntry, _config: GlimmervoidConfig, overrides: Partial<SessionOptions> = {}) => {
    makeSessionCalls += 1;
    if (makeSessionThrowsFirst && makeSessionCalls === 1) throw new Error('the factory refused this child');
    childProjects.push(project);
    const child = new Session({
      id: project.id,
      name: project.name,
      path: project.path,
      resumeSessionId: project.resumeSessionId ?? null,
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
    broadcastControl: makeBroadcastSink(broadcasts, onBroadcastControl),
    spawnGate: holdSpawnGate
      ? { run: (task: () => unknown) => new Promise<unknown>((resolve) => { heldGateTasks.push(() => { resolve(task()); }); }) }
      : createSpawnGate({ memoryAdmission }),
    sessionDocs: createSessionDocsWiring({ broadcastControl: (message) => { broadcasts.push(message); } }),
    memoryAdmission,
    fileClaims: createFileClaims({ findLiveSession: (sessionId) => [parent, ...agentSessions.values()].find((session) => session.id === sessionId) ?? null }),
    reviewComments,
    verification,
    operatorState: operatorStateReading(readAccounts),
    budgetHoldReason,
    logger: logger ?? { warn: () => {} },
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
    wiring, config, spawn, parent, agentSessions, created, childProjects, wired, broadcasts, releaseSpawnGate, untilSpawnGateHolds, releaseHeadroomRead, untilHeadroomReadHolds, setHeadroomBytes, destroyAll,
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

const HOUR_MS = 3_600_000;
const signedInAccount = (agent: string, accountId: string | null, label: string): AgentAccountStatus => ({
  accountId, agent, label, plan: null, detail: 'owner@example.com', login: { state: 'signed-in', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null }, usedBy: [], isPending: false, isDefault: false, lanes: [],
});
const usedWindow = (pct: number, resetsAtMs: number) => ({ pct, resetsAtMs });

test('accounts lists the ones with room first, soonest weekly reset on top, and tells limited, unread and signed-out accounts apart on every agent', async () => {
  const nowMs = Date.now();
  const inHours = (hours: number) => nowMs + hours * HOUR_MS;
  const fixture = wiringFixture({
    readAccounts: () => ({
      accounts: [
        signedInAccount('claude-code', null, 'Local login'), signedInAccount('claude-code', 'late', 'Late reset'), signedInAccount('claude-code', 'soon', 'Soon reset'), signedInAccount('claude-code', 'unread', 'Unread'),
        { ...signedInAccount('claude-code', 'gone', 'Gone'), login: { state: 'signed-out', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null } },
        { ...signedInAccount('pi', null, 'pi without OpenRouter'), login: { state: 'signed-out', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null } },
        { ...signedInAccount('claude-code', 'new', 'New'), isPending: true },
        signedInAccount('codex', null, 'Codex'),
      ],
      planLimits: [
        { vendor: 'claude', accountId: null, ts: nowMs, fiveHour: usedWindow(100, inHours(2)), sevenDay: usedWindow(40, inHours(50)) },
        { vendor: 'claude', accountId: 'late', ts: nowMs, fiveHour: usedWindow(10, inHours(2)), sevenDay: usedWindow(10, inHours(90)) },
        { vendor: 'claude', accountId: 'soon', ts: nowMs, fiveHour: usedWindow(100, inHours(-1)), sevenDay: usedWindow(70, inHours(20)) },
        { vendor: 'codex', accountId: null, ts: nowMs, fiveHour: usedWindow(5, inHours(1)), sevenDay: usedWindow(100, inHours(30)), buckets: [
          { id: 'codex', label: 'Codex', fiveHour: usedWindow(5, inHours(1)), sevenDay: usedWindow(100, inHours(30)) },
          { id: 'spark', label: 'Spark', fiveHour: usedWindow(0, inHours(1)), sevenDay: null },
        ] },
        { vendor: 'antigravity', accountId: null, ts: nowMs, fiveHour: usedWindow(100, inHours(1)), sevenDay: usedWindow(50, inHours(40)), buckets: [
          { id: 'gemini', label: 'Gemini', fiveHour: usedWindow(100, inHours(1)), sevenDay: usedWindow(50, inHours(40)) },
          { id: '3p', label: '3rd-party', fiveHour: usedWindow(0, inHours(1)), sevenDay: usedWindow(0, inHours(40)) },
        ] },
      ],
    }),
  });
  const readRows = async () => {
    const reply = await fixture.wiring.handle(fixture.parent, 'accounts', {});
    assert.equal(reply.status, 200);
    assert.doesNotMatch(JSON.stringify(reply.body), /owner@example\.com/);
    return AgentAccountsReply.parse(reply.body).accounts;
  };
  try {
    const rows = await readRows();
    assert.deepEqual(rows.map(({ account, status }) => [account, status]), [
      ['Soon reset', 'open'], ['machine', 'open'], ['Late reset', 'open'], ['Unread', 'unknown'], ['Local login', 'limited'], ['Codex', 'limited'], ['Gone', 'signed-out'],
    ]);
    assert.equal(rows[0].windows[0].usedPercent, 0, 'a window past its reset is empty again');
    assert.equal(rows[4].isCurrent, true);
    assert.equal(rows[4].limitedUntil, new Date(inHours(2)).toISOString());
    assert.equal(rows[5].limitedUntil, new Date(inHours(30)).toISOString());
  } finally {
    fixture.destroyAll();
  }
});

test('usage read from a spawned child counts against the account the child runs on', () => {
  const child = { id: 'child', agentId: 'claude-code', ephemeral: true, accountIdInUse: 'claude-work' };
  const usage = createUsageWiring({ config: {}, storeFolder: path.join(os.tmpdir(), 'usage-scan'), sessions: new JoinedSessions([new Map(), new Map([[child.id, child]])]) });
  usage.ingestStatusline({ rate_limits: { five_hour: { used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + 3600 } } }, child.id);
  assert.deepEqual(usage.getAccountPlanLimitsMessages().map(({ accountId }) => accountId), ['claude-work']);
});

test('a child stopped by a usage limit tells its parent to carry on elsewhere, whether its agent reports the limit or only its account reads full', async () => {
  let fiveHourPercent = 20;
  const fixture = wiringFixture({
    readAccounts: () => ({
      accounts: [signedInAccount('claude-code', null, 'Local login')],
      planLimits: [{ vendor: 'claude', accountId: null, ts: Date.now(), fiveHour: usedWindow(fiveHourPercent, Date.now() + HOUR_MS), sevenDay: null }],
    }),
  });
  const newNotes = async () => AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels.flatMap(({ entries }) => entries.map(({ text }) => text));
  try {
    await fixture.spawn(fixture.parent, { prompt: 'build it' });
    const child = fixture.created[0];
    const finishTurn = () => child.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    finishTurn();
    assert.doesNotMatch((await newNotes()).join(), /usage limit/);
    fiveHourPercent = 100;
    finishTurn();
    assert.match((await newNotes()).join(), /is Idle, and its account is at its usage limit\. .*run glimmervoid accounts .*do not ask the operator/);
    fiveHourPercent = 20;
    await child.start();
    child.transition('first_output');
    child.ingestHookSignal({ signal: 'resume', source: 'hook', event: 'UserPromptSubmit', payload: {}, ts: Date.now() });
    const rateLimitStop = { hook_event_name: 'StopFailure', error: 'rate_limit' };
    assert.equal(child.state, STATES.RUNNING);
    const signal = claudeCode.hooks?.mapSignal('StopFailure', rateLimitStop);
    assert.ok(signal);
    child.ingestHookSignal({ signal, source: 'hook', event: 'StopFailure', payload: rateLimitStop, ts: Date.now(), promptKind: claudeCode.hooks?.mapPromptKind('StopFailure', rateLimitStop) ?? undefined });
    assert.equal(child.isWaitingOnRateLimit, true);
    assert.match((await newNotes()).join(), /stopped at the usage limit of its account\. .*run glimmervoid accounts/);
    fiveHourPercent = 100;
    child._pendingPromptKind = 'permission';
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.WAITING });
    assert.doesNotMatch((await newNotes()).join(), /usage limit/, 'a permission wait on a full account is still a permission wait');
    fiveHourPercent = 20;
    await fixture.spawn(fixture.parent, { prompt: 'build more' });
    const lateChild = fixture.created[1];
    await lateChild.start();
    lateChild.transition('first_output');
    lateChild.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    assert.doesNotMatch((await newNotes()).join(), /usage limit/);
    lateChild.noteUsageLimit({ resetsAtMs: Date.now() + HOUR_MS, window: 'usage' });
    assert.match((await newNotes()).join(), /its account is at its usage limit/, 'a limit recorded after the stop still reaches the parent');
  } finally {
    fixture.destroyAll();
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
  try {
    assert.equal((await otherAgentFixture.spawn(otherAgentFixture.parent, { prompt: 'codex child', agent: 'codex' })).status, 200);
    assert.equal(otherAgentFixture.childProjects[0].accountId, 'codex-team');
    assert.equal((await otherAgentFixture.spawn(otherAgentFixture.parent, { prompt: 'local row by its shown label', account: ' local LOGIN ' })).status, 200);
    assert.equal(otherAgentFixture.childProjects[1].accountId, undefined);
  } finally {
    otherAgentFixture.destroyAll();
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

const SAVED_CONVERSATION = 'a1b2c3d4-0000-4000-8000-000000000001';
const UNKNOWN_CONVERSATION = 'b1b2c3d4-0000-4000-8000-000000000002';

interface AgentHomesFixture {
  root: string;
  writeClaudeSettings(folder: string, settings: Record<string, unknown>): void;
}

async function withSavedConversations(run: (homes: AgentHomesFixture) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-spawn-resume-'));
  const previousHomes = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  const claudeProject = path.join(root, 'projects', 'saved');
  const codexDay = path.join(root, 'codex', 'sessions', '2026', '12', '14');
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.mkdirSync(codexDay, { recursive: true });
  fs.writeFileSync(path.join(claudeProject, `${SAVED_CONVERSATION}.jsonl`), '');
  fs.writeFileSync(path.join(codexDay, `rollout-2026-12-14T10-00-00-${SAVED_CONVERSATION}.jsonl`), '');
  process.env.CLAUDE_CONFIG_DIR = root;
  process.env.CODEX_HOME = path.join(root, 'codex');
  const writeClaudeSettings = (folder: string, settings: Record<string, unknown>) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, '.claude.json'), JSON.stringify(settings));
  };
  try {
    await run({ root, writeClaudeSettings });
  } finally {
    for (const [name, value] of Object.entries(previousHomes)) {
      delete process.env[name];
      if (value !== undefined) process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a spawn naming resume and chrome launches the child in that conversation with the browser flag, and refuses a missing conversation or chrome on an agent without one', async () => {
  await withSavedConversations(async ({ root, writeClaudeSettings }) => {
    writeClaudeSettings(root, { hasCompletedClaudeInChromeOnboarding: true });
    const fixture = wiringFixture();
    try {
      const reply = await fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'claude-code', resume: SAVED_CONVERSATION, chrome: true });
      assert.equal(reply.status, 200);
      assert.equal(fixture.childProjects[0].resumeSessionId, SAVED_CONVERSATION);
      assert.deepEqual(fixture.created[0]._extraClaudeArgs, ['--chrome']);
      const missing = await fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'claude-code', resume: UNKNOWN_CONVERSATION });
      assert.equal(missing.status, 400);
      assert.match(String(missing.body.error), new RegExp(`No conversation ${UNKNOWN_CONVERSATION} was found`));
      const codexChrome = await fixture.spawn(fixture.parent, { prompt: 'browse', agent: 'codex', chrome: true });
      assert.equal(codexChrome.status, 400);
      assert.match(String(codexChrome.body.error), /chrome needs claude-code/);
      const flagShaped = await fixture.spawn(fixture.parent, { prompt: 'go on', resume: '--dangerously-skip-permissions' });
      assert.equal(flagShaped.status, 400);
      assert.equal(fixture.childProjects.length, 1);
    } finally {
      fixture.destroyAll();
    }
  });
});

test('a Codex spawn resumes a conversation with a rollout on this machine and refuses an unknown one', async () => {
  await withSavedConversations(async () => {
    const fixture = wiringFixture();
    try {
      const unknown = await fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'codex', resume: UNKNOWN_CONVERSATION });
      assert.equal(unknown.status, 400);
      assert.match(String(unknown.body.error), new RegExp(`No conversation ${UNKNOWN_CONVERSATION} was found`));
      assert.equal(fixture.childProjects.length, 0);
      const known = await fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'codex', resume: SAVED_CONVERSATION });
      assert.equal(known.status, 200);
      assert.equal(fixture.childProjects[0].resumeSessionId, SAVED_CONVERSATION);
    } finally {
      fixture.destroyAll();
    }
  });
});

test('a spawn refuses a conversation its parent or another child is running, and names the holder', async () => {
  await withSavedConversations(async () => {
    const fixture = wiringFixture();
    const resumeSaved = (name: string) => fixture.spawn(fixture.parent, { prompt: 'Review the patch', name, agent: 'claude-code', resume: SAVED_CONVERSATION });
    try {
      fixture.parent.setResumeConversation(SAVED_CONVERSATION);
      const heldByParent = await resumeSaved('first helper');
      assert.equal(heldByParent.status, 400);
      assert.match(String(heldByParent.body.error), /belongs to the session "parent"/);
      const heldInOtherCase = await fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'claude-code', resume: SAVED_CONVERSATION.toUpperCase() });
      assert.match(String(heldInOtherCase.body.error), /belongs to the session "parent"/);
      fixture.parent.setResumeConversation(null);
      assert.equal((await resumeSaved('first helper')).status, 200);
      const heldByChild = await resumeSaved('second helper');
      assert.equal(heldByChild.status, 400);
      assert.match(String(heldByChild.body.error), /belongs to the session "Review the patch"/);
      assert.equal(fixture.childProjects.length, 1);
    } finally {
      fixture.destroyAll();
    }
  });
});

test('two spawns asking for one conversation at the same time start only one child', async () => {
  await withSavedConversations(async () => {
    const fixture = wiringFixture();
    const resumeSaved = () => fixture.spawn(fixture.parent, { prompt: 'go on', agent: 'claude-code', resume: SAVED_CONVERSATION });
    try {
      const replies = await Promise.all([resumeSaved(), resumeSaved()]);
      assert.equal(replies.filter(({ status }) => status === 200).length, 1);
      assert.match(String(replies.find(({ status }) => status !== 200)?.body.error), /belongs to the session/);
      assert.equal(fixture.childProjects.length, 1);
    } finally {
      fixture.destroyAll();
    }
  });
});

test('chrome is refused until Claude in Chrome setup is done for the login or account the child runs under', async () => {
  await withSavedConversations(async ({ root, writeClaudeSettings }) => {
    const accountFolder = path.join(root, 'work-account');
    const workAccount: AgentAccount = { id: 'claude-work', agent: 'claude-code', label: 'Work', folder: accountFolder };
    const fixture = wiringFixture({ agentAccounts: [workAccount] });
    const spawnWithChrome = (account: string) => fixture.spawn(fixture.parent, { prompt: 'browse', agent: 'claude-code', account, chrome: true });
    try {
      for (const unfinishedSettings of [{}, { hasCompletedClaudeInChromeOnboarding: false }]) {
        writeClaudeSettings(root, unfinishedSettings);
        writeClaudeSettings(accountFolder, {});
        for (const account of ['machine', 'Work']) {
          const refused = await spawnWithChrome(account);
          assert.equal(refused.status, 400);
          assert.match(String(refused.body.error), /run claude --chrome once/);
        }
      }
      assert.equal(fixture.childProjects.length, 0);
      writeClaudeSettings(root, {});
      writeClaudeSettings(accountFolder, { hasCompletedClaudeInChromeOnboarding: true });
      assert.equal((await spawnWithChrome('machine')).status, 400);
      assert.equal((await spawnWithChrome('Work')).status, 200);
      writeClaudeSettings(root, { hasCompletedClaudeInChromeOnboarding: false });
      assert.equal((await spawnWithChrome('Work')).status, 400, 'an unfinished machine login setting replaces the account one at launch');
      writeClaudeSettings(root, { hasCompletedClaudeInChromeOnboarding: true });
      writeClaudeSettings(accountFolder, {});
      assert.equal((await spawnWithChrome('Work')).status, 200, 'an account takes the machine login setting at launch');
    } finally {
      fixture.destroyAll();
    }
  });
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

test('a spawn under low memory waits for headroom and succeeds once memory frees, and refuses with 503 once the wait deadline expires', async () => {
  const realNowMs = globalClock.nowMs;
  let fakeNowMs = realNowMs();
  globalClock.nowMs = () => fakeNowMs;
  const waitResolvers: (() => void)[] = [];
  const waitFixture = wiringFixture({
    headroomBytes: 100 * 1024 * 1024,
    memorySleep: (ms) => new Promise((resolve) => {
      waitResolvers.push(() => { fakeNowMs += ms; resolve(); });
    }),
  });
  const lowFixture = wiringFixture({
    headroomBytes: 100 * 1024 * 1024,
    memorySleep: async (ms) => { fakeNowMs += ms; },
  });
  const roomForOneFixture = wiringFixture({
    headroomBytes: 1000 * 1024 * 1024,
    memorySleep: async (ms) => { fakeNowMs += ms; },
  });
  try {
    const waitingSpawn = waitFixture.spawn(waitFixture.parent, { prompt: 'wait for headroom' });
    await waitFor(() => waitResolvers.length === 1, 'spawn to enter headroom wait');
    waitFixture.setHeadroomBytes(2000 * 1024 * 1024);
    waitResolvers.shift()?.();
    const admittedAfterWait = await waitingSpawn;
    assert.equal(admittedAfterWait.status, 200);
    assert.equal(waitFixture.created.length, 1);

    const reply = await lowFixture.spawn(lowFixture.parent, { prompt: 'review the diff' });
    assert.equal(reply.status, 503);
    assert.match(String(reply.body.error), /memory is low: 100 MB free, and a new session needs 600 MB/);
    assert.equal(lowFixture.agentSessions.size, 0, 'the outwaited child left the live map');
    assert.equal(lowFixture.parent.agentSpawnBudget().liveChildren, 0);

    const admitted = await roomForOneFixture.spawn(roomForOneFixture.parent, { prompt: 'review the diff' });
    assert.equal(admitted.status, 200);
    roomForOneFixture.created[0].measureResidentBytes = async () => 0;
    const refused = await roomForOneFixture.spawn(roomForOneFixture.parent, { prompt: 'review the tests' });
    assert.equal(refused.status, 503);
    assert.match(String(refused.body.error), /memory is low: 1000 MB free \(600 MB held for recent starts\), and a new session needs 600 MB/);
    assert.equal(roomForOneFixture.agentSessions.size, 1, 'the outwaited second spawn left no live child');
  } finally {
    globalClock.nowMs = realNowMs;
    waitFixture.destroyAll();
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

test('the sessions command follows the sidebar name through refinement, custom edits and reset', async () => {
  const fixture = wiringFixture();
  const { parent, wiring } = fixture;
  const checkName = async (expected: string) => {
    const reply = await wiring.handle(parent, 'sessions', {});
    assert.equal(reply.status, 200);
    const snapshot = parent.toSnapshot();
    assert.equal(snapshot.name, expected);
    assert.equal('taskTitle' in snapshot, false);
    assert.equal(projectSessionCard(parent).session, expected);
    const listed = AGENT_REPLY_SCHEMAS.sessions.parse(reply.body);
    assert.ok(listed.ok);
    assert.equal(listed.sessions.find((row) => row.id === parent.id)?.name, expected);
  };
  try {
    await checkName('parent');
    parent.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'Draw the waveform overlay' } });
    await checkName('Draw the waveform overlay');
    parent.applyTaskTitleRefinement({ action: 'replace', title: 'Voice to text waveform overlay' });
    await checkName('Voice to text waveform overlay');
    parent.setCustomTitle('Pinned label');
    await checkName('Pinned label');
    parent.setCustomTitle(null);
    await checkName('Voice to text waveform overlay');
    parent._prepareRestart({ fresh: true });
    await checkName('parent');
  } finally {
    fixture.destroyAll();
  }
});

test('children with the same sidebar name need a unique handle or id', async () => {
  const fixture = wiringFixture();
  const { parent, wiring } = fixture;
  try {
    const first = await fixture.spawn(parent, { name: 'left', prompt: 'Review the patch' });
    const second = await fixture.spawn(parent, { name: 'right', prompt: 'Review the patch' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const ambiguous = await wiring.handle(parent, 'close', { child: 'Review the patch' });
    assert.ok(typeof ambiguous.body.error === 'string');
    assert.match(ambiguous.body.error, /more than one session/);
    assert.equal(fixture.agentSessions.size, 2);
    assert.equal((await wiring.handle(parent, 'read', { child: first.body.name })).status, 200);
    assert.equal((await wiring.handle(parent, 'read', { child: second.body.sessionId })).status, 200);
    const third = await fixture.spawn(parent, { prompt: 'Review the patch' });
    assert.equal(third.body.name, 'Review the patch');
    const byHandle = await wiring.handle(parent, 'read', { child: third.body.name });
    assert.equal(byHandle.status, 200);
    assert.equal(AgentReadReply.parse(byHandle.body).channels[0].sessionId, third.body.sessionId);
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
      nameSource: 'automatic',
      id: reply.body.sessionId,
      session: reply.body.name,
      path: fixture.parent.path,
      agent: fixture.parent.agentId,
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

test('a parent destroyed, exited, or stopped while its spawn waits for memory headroom returns 409 with no orphaned child, and a budget hold activating during wait returns 429', async () => {
  const destroyFixture = wiringFixture({ holdFirstHeadroomRead: true });
  const exitFixture = wiringFixture({ holdFirstHeadroomRead: true });
  const killFixture = wiringFixture({ holdFirstHeadroomRead: true });
  let budgetHold: string | null = null;
  const budgetFixture = wiringFixture({ holdFirstHeadroomRead: true, budgetHoldReason: () => budgetHold });
  try {
    const destroyPending = destroyFixture.spawn(destroyFixture.parent, { prompt: 'review the diff' });
    await destroyFixture.untilHeadroomReadHolds();
    destroyFixture.parent.destroy();
    destroyFixture.releaseHeadroomRead();
    const destroyReply = await destroyPending;
    assert.equal(destroyReply.status, 409);
    assert.equal(destroyFixture.agentSessions.size, 0, 'no orphaned child remains after parent destroy');
    assert.equal(destroyFixture.broadcasts.filter((message) => message.type === 'session-added').length, 0);

    const exitPending = exitFixture.spawn(exitFixture.parent, { prompt: 'review the diff' });
    await exitFixture.untilHeadroomReadHolds();
    exitFixture.parent.emit('exit');
    exitFixture.releaseHeadroomRead();
    const exitReply = await exitPending;
    assert.equal(exitReply.status, 409);
    assert.equal(exitFixture.agentSessions.size, 0, 'no orphaned child remains after parent natural exit');
    assert.equal(exitFixture.broadcasts.filter((message) => message.type === 'session-added').length, 0);

    await killFixture.parent.start();
    const killPending = killFixture.spawn(killFixture.parent, { prompt: 'review the diff' });
    await killFixture.untilHeadroomReadHolds();
    killFixture.parent.killSession();
    killFixture.releaseHeadroomRead();
    const killReply = await killPending;
    assert.equal(killReply.status, 409);
    assert.equal(killFixture.agentSessions.size, 0, 'no orphaned child remains after parent killSession');
    assert.equal(killFixture.broadcasts.filter((message) => message.type === 'session-added').length, 0);

    const budgetPending = budgetFixture.spawn(budgetFixture.parent, { prompt: 'review the diff' });
    await budgetFixture.untilHeadroomReadHolds();
    budgetHold = 'daily budget reached';
    budgetFixture.releaseHeadroomRead();
    const budgetReply = await budgetPending;
    assert.equal(budgetReply.status, 429);
    assert.ok(typeof budgetReply.body.error === 'string' && /daily budget reached/.test(budgetReply.body.error));
    assert.equal(budgetFixture.agentSessions.size, 0, 'no child starts when a budget hold engages during headroom wait');
    assert.equal(budgetFixture.broadcasts.filter((message) => message.type === 'session-added').length, 0);
  } finally {
    destroyFixture.destroyAll();
    exitFixture.destroyAll();
    killFixture.destroyAll();
    budgetFixture.destroyAll();
  }
});

test('the shared session card projection carries exactly the session-added payload fields', () => {
  const source = {
    id: 'child-id',
    name: 'child name',
    nameSource: 'configured' as const,
    path: '/repo',
    state: STATES.DORMANT,
    agentId: 'codex',
    stateSince: 1700000000000,
    dangerouslySkipPermissions: true,
    isWorktree: false,
    resumeSessionId: null,
    ephemeral: true,
  };
  const ephemeralCard = projectSessionCard(source);
  assert.deepEqual(ephemeralCard, {
    id: 'child-id',
    session: 'child name',
    nameSource: 'configured',
    path: '/repo',
    agent: 'codex',
    state: STATES.DORMANT,
    stateSince: 1700000000000,
    skipPerms: true,
    saneYolo: false,
    worktree: false,
    resumeSessionId: null,
    ephemeral: true,
  });
  assert.equal(SessionCardFields.safeParse(ephemeralCard).success, true, 'the card satisfies the wire contract');
  const operatorCard = projectSessionCard({ ...source, ephemeral: false });
  assert.equal(operatorCard.ephemeral, false, 'an operator card carries the flag its own session owns');
  const flaglessCard = projectSessionCard({ ...source, ephemeral: undefined });
  assert.equal('ephemeral' in flaglessCard, false, 'a source without the flag leaves it off the wire');
  const pickedModelCard = projectSessionCard({ ...source, agentSetup: { agent: 'codex', model: 'gpt-5', options: [], instructions: 'Keep diffs small' } });
  assert.deepEqual(pickedModelCard.modelSelection, { agent: 'codex', model: 'gpt-5', options: [] }, 'a session started on a picked model tells Chat which one, without its instructions');
});

test('limits tells a session which commands answer', async () => {
  const fixture = wiringFixture();
  const ephemeralLane = new Session({ id: 'review-lane', name: 'review', path: process.cwd(), ephemeral: true, ptySpawn: () => fakePty() });
  const limitsOf = async (session: Session) => {
    const reply = await fixture.wiring.handle(session, 'limits', {});
    assert.equal(reply.status, 200);
    return AgentLimitsReply.parse(reply.body);
  };
  try {
    const operatorLimits = await limitsOf(fixture.parent);
    assert.deepEqual(operatorLimits.commands, [
      { name: 'push', answers: false, reason: 'this session has no worktree of its own, so there is nothing of its own to land' },
      ...['spawn', 'send', 'read', 'steering', 'close', 'attention', 'sessions', 'edit', 'prs', 'link-pr', 'settings', 'why', 'whiteboard', 'checkout', 'packs', 'need', 'secrets', 'comments', 'wake', 'memory', 'claim', 'display', 'done', 'check', 'accounts', 'machines'].map((name) => ({ name, answers: true })),
      { name: 'show', answers: true },
    ]);
    const laneLimits = await limitsOf(ephemeralLane);
    assert.deepEqual(laneLimits.commands.map(({ name, answers }) => [name, answers]), [
      ['push', false], ['spawn', false], ['send', false], ['read', false], ['steering', true], ['close', false], ['attention', false], ['sessions', true], ['edit', false],
      ['prs', false], ['link-pr', false], ['settings', false], ['why', true], ['whiteboard', false], ['checkout', false], ['packs', false], ['need', false], ['secrets', false], ['comments', false], ['wake', false], ['memory', false], ['claim', false], ['display', false], ['done', false], ['check', false], ['accounts', false], ['machines', false], ['show', false],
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
      [ephemeralLane, laneLimits, 'link-pr', { pr: 'acme/app#12' }],
      [ephemeralLane, laneLimits, 'settings', { command: 'list' }],
      [ephemeralLane, laneLimits, 'checkout', { repo: 'dotfiles' }],
      [ephemeralLane, laneLimits, 'comments', { command: 'list' }],
    ];
    for (const [session, limits, command, payload] of refusedCalls) {
      const refusal = await fixture.wiring.handle(session, command, payload);
      assert.equal(refusal.body.error, limits.commands.find(({ name }) => name === command)?.reason, `${command} is refused for the reason limits gave`);
    }
  } finally {
    ephemeralLane.destroy();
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

test('a snoozed session wakes for a channel message once the budget hold lifts, resuming its conversation with the message line, and for a queued board answer, and without a conversation a spawned session starts from its brief while an ordinary one stays dormant', async () => {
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
    await waitFor(() => child.state !== STATES.DORMANT && resumePrompts.length === 2, 'a spawned session with no saved conversation to be started by a channel message, from its brief', 10_000);

    let parentStartCount = 0;
    fixture.parent.start = async () => { parentStartCount += 1; };
    assert.equal(fixture.parent.state, STATES.DORMANT);
    assert.equal((await fixture.wiring.handle(child, 'send', { words: ['halfway there'] })).status, 200);

    child._resumeSessionId = 'conversation-1';
    assert.equal(child.snooze('operator').ok, true);
    await waitFor(() => child.state === STATES.DORMANT, 'child to be snoozed a third time');
    assert.equal(child.queueChatMessage('Use the second option', [], 'board-answer').ok, true);
    child.resumeIfSnoozed();
    assert.deepEqual([child.state === STATES.DORMANT, resumePrompts.length], [false, 3], 'a board answer queued for a snoozed session starts it');
    assert.equal(parentStartCount, 0, 'an ordinary session with no saved conversation is not started by a channel message');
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

test('a session with a live child refuses snooze and is passed over by the idle sweep, which snoozes the next idle session, then the parent once its child is closed', async () => {
  const fixture = wiringFixture();
  const bystander = new Session({ id: 'bystander', name: 'bystander', path: process.cwd(), ptySpawn: () => fakePty() });
  const idleSessions = new Map([[fixture.parent.id, fixture.parent], [bystander.id, bystander]]);
  const health = createBackendHealth({
    sessions: idleSessions,
    sessionDataClients: new Map(),
    nowMs: () => Date.now() + 60_000,
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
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
    sessionDataClients: new Map(),
    lastTerminalViewerLeftAtMs: pressureViewerLeftAtMs,
    nowMs: () => currentNowMs,
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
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
    phoneAlerts: { recheck: () => {} },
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
    sessionDataClients: webSockets.sessionDataClients,
    sessionViewerStates: webSockets.sessionViewerStates,
    lastTerminalViewerLeftAtMs: webSockets.lastTerminalViewerLeftAtMs,
    nowMs: () => currentNowMs,
    idleHibernation: { headroomFloorBytes: 1, readHeadroom: async () => ({ ok: true, headroomBytes: 0 }) },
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

test('siblings the same parent spawned message each other and see each other\'s file claims, and a parent reaches its child by to',async () => {
  const fixture = wiringFixture();
  try {
    const first = await fixture.spawn(fixture.parent, { prompt: 'build the api' });
    const second = await fixture.spawn(fixture.parent, { prompt: 'build the ui' });
    const [firstChild, secondChild] = fixture.created;
    const firstId = String(first.body.sessionId);
    const secondId = String(second.body.sessionId);
    assert.equal((await fixture.wiring.handle(firstChild, 'send', { words: ['the', 'api', 'shape', 'changed'], to: secondId })).status, 200);
    const secondRead = AgentReadReply.parse((await fixture.wiring.handle(secondChild, 'read', {})).body).channels;
    assert.deepEqual(secondRead.flatMap(({ entries }) => entries.map(({ from, text }) => [from, text])), [['sibling', `${firstChild.name} (${firstId}): the api shape changed`]]);
    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: ['hello'], to: secondId })).status, 200);
    const fromParent = AgentReadReply.parse((await fixture.wiring.handle(secondChild, 'read', {})).body).channels;
    assert.deepEqual(fromParent.flatMap(({ entries }) => entries.map(({ from, text }) => [from, text])), [['parent', 'hello']]);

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
    fixture.destroyAll();
  }
});

test('one send limit holds across siblings and other sessions sent to at once, and a name two live sessions share is refused', async () => {
  const fixture = wiringFixture();
  const stranger = new Session({ id: 'stranger', name: 'build the ui', path: process.cwd(), ptySpawn: () => fakePty() });
  try {
    const first = await fixture.spawn(fixture.parent, { prompt: 'build the api' });
    const second = await fixture.spawn(fixture.parent, { prompt: 'build the ui' });
    await stranger.start();
    fixture.agentSessions.set(stranger.id, stranger);
    assert.deepEqual([first.status, second.status], [200, 200]);
    const [firstChild, secondChild] = fixture.created;
    assert.equal(secondChild.name, stranger.name);

    for (const sender of [fixture.parent, firstChild]) {
      const reply = await fixture.wiring.handle(sender, 'send', { words: ['hi'], to: 'build the ui' });
      assert.equal(reply.status, 404, sender.name);
      assert.match(JSON.stringify(reply.body), /more than one session/);
    }

    const statuses: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const replies = await Promise.all([secondChild.id, ...Array.from({ length: 4 }, () => stranger.id)].map((to, index) => fixture.wiring.handle(firstChild, 'send', { words: [`note ${round} ${index}`], to })));
      statuses.push(...replies.map(({ status }) => status));
    }
    assert.equal(statuses.filter((status) => status === 200).length, 6);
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

test('spawned sessions outlive a parent that restarts or whose agent quits, and close when the parent is stopped or finished', async () => {
  const fixture = wiringFixture();
  const { parent } = fixture;
  notificationWiring([], { projects: [{ id: parent.id, name: parent.name, path: parent.path }], removeExitedSession: () => parent.destroy() })(parent);
  try {
    await parent.start();
    parent.transition('first_output');
    const spawned = await fixture.spawn(parent, { prompt: 'build the slice' });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];

    assert.equal(parent.forceRestart(), true);
    await parent._handlePtyExit(0, null);
    await waitFor(() => parent.hasLivePty && parent.state === STATES.STARTING, 'parent to restart');
    assert.equal(child._destroyed, false, 'a restart keeps the child');
    parent.transition('first_output');

    await parent._handlePtyExit(0, null);
    assert.equal(parent.state, STATES.DONE);
    assert.equal(child._destroyed, false, 'an agent that quits by itself keeps the child');

    assert.equal(parent.restart(), true);
    await waitFor(() => parent.hasLivePty && parent.state === STATES.STARTING, 'parent to start again');
    assert.equal((await fixture.wiring.handle(child, 'send', { words: ['slice done'] })).status, 200);
    const channels = AgentReadReply.parse((await fixture.wiring.handle(parent, 'read', { child: childId })).body).channels;
    assert.ok(channels[0]?.entries.some(({ text }) => text === 'slice done'), 'the restarted parent still reads its child');

    assert.equal(parent.killSession(), true);
    assert.equal(child._destroyed, true, 'stopping the parent closes the child');
    assert.equal((await fixture.spawn(parent, { prompt: 'too late' })).status, 409, 'a stopped parent whose agent has not exited yet spawns nothing');
    assert.equal(fixture.agentSessions.size, 0);

    assert.equal(parent.restart(), true);
    await waitFor(() => parent.hasLivePty && parent.state === STATES.STARTING, 'parent to start once more');
    parent.transition('first_output');
    await fixture.spawn(parent, { prompt: 'build the next slice' });
    const nextChild = fixture.created[1];
    await parent._handlePtyExit(0, null);
    assert.equal(nextChild._destroyed, false);
    assert.equal(parent.finishAndMerge().ok, true);
    await waitFor(() => parent.state === STATES.DORMANT, 'parent to finish');
    assert.equal(nextChild._destroyed, true, 'finishing a parent whose agent already quit closes the child');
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

    await fixture.parent.start();
    assert.equal(fixture.parent.killSession(), true);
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
        const readAfterEnd = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels;
        const endEntries = readAfterEnd.flatMap(({ entries }) => entries.filter(({ from }) => from === 'glimmervoid'));
        assert.deepEqual(
          endEntries.map(({ text, stopReason }) => ({ text, stopReason })),
          [{
            text: hasParentRead ? `${String(spawned.body.name)} ${ending.note}` : `${String(spawned.body.name)} ${ending.note} (without reporting back)`,
            stopReason: hasParentRead ? undefined : 'exited',
          }],
        );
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
    const cleanExitSpawn = await fixture.spawn(fixture.parent, { prompt: 'build the title screen' });
    const cleanExitId = String(cleanExitSpawn.body.sessionId);
    const cleanExitChild = fixture.created[0];
    fixture.parent.transition('user_start');
    fixture.parent.transition('spawn_success', { spawnCwdExists: true });
    fixture.parent.transition('first_output');
    await fixture.wiring.handle(cleanExitChild, 'send', { words: ['title screen landed'] });
    advanceBy(60_000);
    await fixture.wiring.handle(fixture.parent, 'read', { child: cleanExitId });
    pasted.length = 0;

    cleanExitChild.transition('first_output');
    cleanExitChild.transition('new_output');
    await cleanExitChild._handlePtyExit(0, null);
    await settleTurns();
    advanceBy(60_000);
    assert.equal(pasted.length, 0, 'a clean exit after the report is silent');

    const failedSpawn = await fixture.spawn(fixture.parent, { prompt: 'build the settings screen' });
    const failedId = String(failedSpawn.body.sessionId);
    const failedChild = fixture.created[1];
    await fixture.wiring.handle(failedChild, 'send', { words: ['settings screen landed'] });
    advanceBy(60_000);
    await fixture.wiring.handle(fixture.parent, 'read', { child: failedId });
    pasted.length = 0;

    failedChild.transition('first_output');
    failedChild.transition('new_output');
    await failedChild._handlePtyExit(1, null);
    await settleTurns();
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
    assert.deepEqual(pasted(), [`Glimmervoid: ${String(spawned.body.name)}, the session you spawned, has news. Run glimmervoid read and act on it.`]);
    assert.deepEqual(enters(), ['\r']);
    const notes = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body).channels[0]?.entries ?? [];
    assert.deepEqual(notes.map(({ from, stopReason }) => [from, stopReason]), [['glimmervoid', 'lost']]);
    assert.match(notes[0]?.text ?? '', /finished a turn and is Idle without reporting back\. Its last message:\nheld U2 over a HIGH finding$/);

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
      fixture.parent.emit('delivered-input');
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

test('a child that stops while its parent works wakes the parent once the parent turn ends with a background shell still running and the title still spins', async () => {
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
    fixture.parent._hooksReportPrompts = true;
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
    fixture.parent._titleSource.feed(`\x1b]0;${String.fromCharCode(0x2802)} Claude Code\x07`);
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
  hooks: { broadcastControl?: (message: unknown) => void; acknowledge?: (id: string) => void; projects?: ProjectEntry[]; removeExitedSession?: (id: string) => void } = {},
) {
  return createSessionEventWiring({
    configStore: { save: () => null },
    config: { projects: hooks.projects ?? [] },
    removeExitedSession: hooks.removeExitedSession,
    recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: hooks.broadcastControl ?? (() => {}),
    phoneAlerts: { recheck: () => {} },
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
  const enrichPayload = hookProfile.createPayloadEnricher?.(createConversationOwnership()) ?? null;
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
      assert.ok(notice !== null && notice.includes('glimmervoid read and act on it.'), `${agent}: the busy parent's next tool boundary carries the notice`);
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

const TURN_COMPLETE_RECORDINGS = [
  { agent: 'claude-code', fixture: 'v2-claude-code-turn-complete.jsonl' },
  { agent: 'codex', fixture: 'v2-codex-turn-complete.jsonl' },
  { agent: 'antigravity', fixture: 'v2-antigravity-turn-complete.jsonl' },
];

function replayUntilComplete(child: Session, fixture: string): void {
  const { agent, records } = parseRecording(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', fixture), 'utf8'));
  const adapter = resolveAdapter(agent);
  assert.ok(adapter, `${fixture} names a known agent`);
  const hookProfile = hookProfileOf(adapter);
  assert.ok(hookProfile, `${agent} declares hooks`);
  const enrichPayload = hookProfile.createPayloadEnricher?.(createConversationOwnership()) ?? null;
  const router = new HookRouter();
  router.register(child.id, {
    token: 'turn-complete-token',
    onSignal: (signal) => child.ingestHookSignal(signal),
    onEvent: (event, payload) => child.emit('hook-event', { event, payload }),
    hooks: hookProfile,
    enrichPayload: null,
  });
  child.transition('first_output');
  for (const record of records) {
    if (record.type !== 'hook' || !record.event) continue;
    const rawPayload = record.payload ?? {};
    const payload = enrichPayload ? enrichPayload(record.event, rawPayload) : rawPayload;
    router.handle({ glimmervoidId: child.id, event: record.event, token: 'turn-complete-token', payload });
    if (child.state === STATES.COMPLETE) return;
  }
  assert.fail(`${fixture} never put ${agent} in complete`);
}

function makeVerificationFixture(clock: ManualClock, { isSandboxOn = false }: { isSandboxOn?: boolean } = {}) {
  const runsBySession = new Map<string, { sessionId: string; sig: string; status: 'running' | 'passed' | 'failed'; checks: { id: string; command: string; status: 'pass' | 'fail' | 'timeout' | 'skipped'; exitCode: number | null; outputTail: string; doneLineText?: string }[]; finishedAt: number | null }>();
  const fixture = wiringFixture({
    clock,
    verification: {
      checkNow: async () => ({ ok: false, reason: 'not used' }),
      latestRun: (sessionId) => runsBySession.get(sessionId) ?? null,
      isSessionSandboxOn: () => isSandboxOn,
    },
    onBroadcastControl: (message) => {
      if (message.type === 'session-removed' && typeof message.id === 'string') runsBySession.delete(message.id);
    },
  });
  const pasted: string[] = [];
  settleDeliveriesOnClock(fixture.parent, clock, (text) => pasted.push(text));
  fixture.parent.write = () => {};
  fixture.parent.transition('user_start');
  fixture.parent.transition('spawn_success', { spawnCwdExists: true });
  fixture.parent.transition('first_output');
  const readChildEntries = async (childId: string) => {
    const reply = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: childId })).body);
    return reply.channels[0]?.entries ?? [];
  };
  return { fixture, runsBySession, pasted, readChildEntries };
}

test('unfinished child stops and exits wake the parent with lost and exited stopReason across Claude Code, Codex, and Antigravity', async () => {
  for (const { agent, fixture } of TURN_COMPLETE_RECORDINGS) {
    const { clock, advanceBy } = manualClock();
    const parityFixture = wiringFixture({ clock });
    const pasted: string[] = [];
    settleDeliveriesOnClock(parityFixture.parent, clock, (text) => pasted.push(text));
    parityFixture.parent.write = () => {};
    try {
      assert.equal((await parityFixture.spawn(parityFixture.parent, { prompt: 'implement slice', agent })).status, 200);
      const child = parityFixture.created[0];
      parityFixture.parent.transition('user_start');
      parityFixture.parent.transition('spawn_success', { spawnCwdExists: true });
      parityFixture.parent.transition('first_output');

      replayUntilComplete(child, fixture);
      advanceBy(1000);
      assert.equal(pasted.length, 1, `${agent}: parent woken when child finishes turn without reporting`);
      const lostEntries = AgentReadReply.parse((await parityFixture.wiring.handle(parityFixture.parent, 'read', { child: child.id })).body).channels[0]?.entries ?? [];
      assert.equal(lostEntries.length, 1, `${agent}: one lost note posted`);
      assert.equal(lostEntries[0]?.stopReason, 'lost', `${agent}: unfinished turn end carries stopReason lost`);
      assert.match(lostEntries[0]?.text ?? '', /without reporting back/);

      pasted.length = 0;
      advanceBy(WAKE_TURN_START_TIMEOUT_MS);
      child.emit('state-change', { from: STATES.COMPLETE, to: STATES.DONE });
      child.emit('exit', { exitCode: 0, signal: null, reason: null });
      await settleTurns();
      advanceBy(1000);
      assert.equal(pasted.length, 1, `${agent}: reading the lost note did not silence a later unfinished exit`);
      const exitEntries = AgentReadReply.parse((await parityFixture.wiring.handle(parityFixture.parent, 'read', { child: child.id })).body).channels[0]?.entries ?? [];
      assert.equal(exitEntries.at(-1)?.stopReason, 'exited', `${agent}: unfinished exit carries stopReason exited`);
      assert.match(exitEntries.at(-1)?.text ?? '', /without reporting back/);
    } finally {
      parityFixture.destroyAll();
    }
  }
});

test('unmet session done criteria wake the parent, passing done snapshots before session-removed, and follow-up send reopens a finished child', async () => {
  const { clock, advanceBy } = manualClock();
  const { fixture, runsBySession, pasted, readChildEntries } = makeVerificationFixture(clock);
  try {
    const spawned = await fixture.spawn(fixture.parent, { prompt: 'ship feature', done: ['tests pass'] });
    const childId = String(spawned.body.sessionId);
    const child = fixture.created[0];
    Object.defineProperty(child, 'hasOwnWorktree', { value: true, configurable: true });
    stubChildWorktree(child, { dirty: false });

    assert.equal((await fixture.wiring.handle(child, 'send', { words: ['all', 'set'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readChildEntries(childId);
    pasted.length = 0;

    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'wakes when spawn requested done but session done was never set');
    const unsetDoneEntries = await readChildEntries(childId);
    assert.equal(unsetDoneEntries[0]?.stopReason, 'lost');
    assert.match(unsetDoneEntries[0]?.text ?? '', /session done was never set/);

    assert.equal((await fixture.wiring.handle(child, 'done', { lines: [{ text: 'tests pass', command: 'npm test' }] })).status, 200);
    runsBySession.set(childId, { sessionId: childId, sig: 'sig-1', status: 'passed', checks: [{ id: 'agent-done-1', command: 'npm test', status: 'fail', exitCode: 1, outputTail: 'boom', doneLineText: 'tests pass' }], finishedAt: clock.now() });
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'wakes when a session done check failed');
    const failedDoneEntries = await readChildEntries(childId);
    assert.equal(failedDoneEntries[0]?.stopReason, 'lost');
    assert.match(failedDoneEntries[0]?.text ?? '', /tests pass \(fail\)/);

    assert.equal((await fixture.wiring.handle(child, 'done', { lines: [{ text: 'lint passes', command: 'npm run lint' }] })).status, 200);
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'wakes when a replaced done command has not been run');
    const replacedCmdEntries = await readChildEntries(childId);
    assert.equal(replacedCmdEntries[0]?.stopReason, 'lost');
    assert.match(replacedCmdEntries[0]?.text ?? '', /lint passes \(not run\)/);

    assert.equal((await fixture.wiring.handle(child, 'done', { lines: [{ text: 'tests pass', command: 'npm test' }] })).status, 200);
    runsBySession.set(childId, { sessionId: childId, sig: 'sig-2', status: 'passed', checks: [{ id: 'agent-done-1', command: 'npm test', status: 'pass', exitCode: 0, outputTail: '', doneLineText: 'tests pass' }], finishedAt: clock.now() });
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 0, 'finished child with passing session done and report does not re-wake on turn end');
    assert.equal((await readChildEntries(childId))[0]?.stopReason, undefined);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [childId, 'also', 'cover', 'edge', 'case'] })).status, 200);
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    child.emit('state-change', { from: STATES.RUNNING, to: STATES.DORMANT, event: 'user_snooze' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'follow-up send reopens finished child so snoozing without reporting wakes parent');
    const dormantEntries = await readChildEntries(childId);
    assert.equal(dormantEntries[0]?.stopReason, 'lost');
    assert.match(dormantEntries[0]?.text ?? '', /dormant and unreachable without reporting back/);
  } finally {
    fixture.destroyAll();
  }
});

function createRealWorktreeRepo(): { root: string; repoPath: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-stop-reason-')));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.email', 'test@example.com'], repoPath);
  git(['config', 'user.name', 'Test'], repoPath);
  git(['config', 'commit.gpgsign', 'false'], repoPath);
  fs.writeFileSync(path.join(repoPath, 'check.mjs'), 'process.exit(0);\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, 'fail.mjs'), 'process.exit(1);\n', 'utf8');
  git(['add', '-A'], repoPath);
  git(['commit', '-m', 'init'], repoPath);
  return { root, repoPath };
}

test('real worktree exit preserves failing session done, follow-up send invalidates stale verification, sandbox skips stay quiet, and parent close stays silent', async () => {
  const { root, repoPath } = createRealWorktreeRepo();
  const { clock, advanceBy } = manualClock();
  let isSandboxOn = false;
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({}),
    isSessionSandboxOn: () => isSandboxOn,
    broadcastControl: () => {},
    logger: { warn: () => {} },
  });
  const fixture = wiringFixture({
    clock,
    childGitWorkspace: createGitWorkspace(),
    verification,
    onBroadcastControl: (message) => {
      if (message.type === 'session-removed' && typeof message.id === 'string') verification.forgetSession(message.id);
    },
  });
  fixture.parent.path = repoPath;
  const pasted: string[] = [];
  settleDeliveriesOnClock(fixture.parent, clock, (text) => pasted.push(text));
  fixture.parent.write = () => {};
  fixture.parent.transition('user_start');
  fixture.parent.transition('spawn_success', { spawnCwdExists: true });
  fixture.parent.transition('first_output');
  const readEntries = async (childId: string) => AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: childId })).body).channels[0]?.entries ?? [];
  try {
    const failingSpawn = await fixture.spawn(fixture.parent, { prompt: 'fix check', done: ['check passes'] });
    const failingId = String(failingSpawn.body.sessionId);
    const failingChild = fixture.created[0];
    verification.attachSession(failingChild);
    assert.equal(failingChild.hasOwnWorktree, true, 'real worktree provisioned');
    assert.equal((await fixture.wiring.handle(failingChild, 'done', { lines: [{ text: 'check passes', command: 'node fail.mjs' }] })).status, 200);
    assert.equal((await fixture.wiring.handle(failingChild, 'check', {})).body.passed, false);
    assert.equal((await fixture.wiring.handle(failingChild, 'send', { words: ['done'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readEntries(failingId);
    pasted.length = 0;

    await failingChild._handlePtyExit(0, null);
    await settleTurns();
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(failingChild.hasOwnWorktree, false, 'clean worktree was discarded by _handlePtyExit before emit exit');
    assert.equal(pasted.length, 1, 'clean-worktree exit with failing session done still wakes parent');
    const failingExitEntries = await readEntries(failingId);
    assert.equal(failingExitEntries.at(-1)?.stopReason, 'exited');
    assert.match(failingExitEntries.at(-1)?.text ?? '', /check passes \(fail\)/);

    const followUpSpawn = await fixture.spawn(fixture.parent, { prompt: 'keep check green', done: ['script passes'] });
    const followUpId = String(followUpSpawn.body.sessionId);
    const followUpChild = fixture.created[1];
    verification.attachSession(followUpChild);
    assert.equal((await fixture.wiring.handle(followUpChild, 'done', { lines: [{ text: 'script passes', command: 'node check.mjs' }] })).status, 200);
    assert.equal((await fixture.wiring.handle(followUpChild, 'check', {})).body.passed, true);
    assert.equal((await fixture.wiring.handle(followUpChild, 'send', { words: ['turn 1 ok'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readEntries(followUpId);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'send', { words: [followUpId, 'change', 'check'] })).status, 200);
    assert.ok(followUpChild.worktreeDir);
    fs.writeFileSync(path.join(followUpChild.worktreeDir, 'check.mjs'), 'process.exit(1);\n', 'utf8');
    assert.equal((await fixture.wiring.handle(followUpChild, 'send', { words: ['turn 2 without check'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readEntries(followUpId);
    pasted.length = 0;
    followUpChild.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'stale pre-followup passing run does not satisfy reopened assignment');
    const staleEntries = await readEntries(followUpId);
    assert.equal(staleEntries[0]?.stopReason, 'lost');
    assert.match(staleEntries[0]?.text ?? '', /not run since the follow-up message/);

    isSandboxOn = true;
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    followUpChild.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 0, 'sandboxed session with declared session done and report stays quiet');
    assert.equal((await readEntries(followUpId))[0]?.stopReason, undefined);

    assert.equal((await fixture.wiring.handle(fixture.parent, 'close', { child: followUpId, discard: true })).status, 200);
    await settleTurns();
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 0, 'parent-initiated close stays silent with no stopReason');
    assert.deepEqual(await readEntries(followUpId), []);
  } finally {
    await verification.stop();
    fixture.destroyAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real worktree signatures match verification runs on turn end and exit, catch post-check edits as stale, and post one waking entry on a single child kill', async () => {
  const { root, repoPath } = createRealWorktreeRepo();
  const { clock, advanceBy } = manualClock();
  const channelLogs: string[] = [];
  const verification = createVerificationWiring({
    getVerificationConfig: () => ({}),
    isSessionSandboxOn: () => false,
    broadcastControl: () => {},
    logger: { warn: () => {} },
  });
  const fixture = wiringFixture({
    clock,
    childGitWorkspace: createGitWorkspace(),
    verification,
    logger: { warn: (line: string) => channelLogs.push(line) },
    onBroadcastControl: (message) => {
      if (message.type === 'session-removed' && typeof message.id === 'string') verification.forgetSession(message.id);
    },
  });
  fixture.parent.path = repoPath;
  const pasted: string[] = [];
  settleDeliveriesOnClock(fixture.parent, clock, (text) => pasted.push(text));
  fixture.parent.write = () => {};
  fixture.parent.transition('user_start');
  fixture.parent.transition('spawn_success', { spawnCwdExists: true });
  fixture.parent.transition('first_output');
  const readEntries = async (childId: string) => AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', { child: childId })).body).channels[0]?.entries ?? [];
  try {
    const cleanSpawn = await fixture.spawn(fixture.parent, { prompt: 'edit and verify', done: ['script passes'] });
    const cleanId = String(cleanSpawn.body.sessionId);
    const cleanChild = fixture.created[0];
    verification.attachSession(cleanChild);
    assert.ok(cleanChild.worktreeDir);
    fs.writeFileSync(path.join(cleanChild.worktreeDir, 'edited.txt'), 'first edit\n', 'utf8');
    await cleanChild.checkWorktreeChange();
    assert.equal((await fixture.wiring.handle(cleanChild, 'done', { lines: [{ text: 'script passes', command: 'node check.mjs' }] })).status, 200);
    assert.equal((await fixture.wiring.handle(cleanChild, 'check', {})).body.passed, true);
    await cleanChild.checkWorktreeChange();
    assert.equal((await fixture.wiring.handle(cleanChild, 'send', { words: ['all', 'verified'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readEntries(cleanId);
    pasted.length = 0;

    cleanChild.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 0, 'passing child with real worktree signature stays quiet on turn end');
    const turnEndEntries = await readEntries(cleanId);
    assert.equal(turnEndEntries[0]?.stopReason, undefined, 'no lost stopReason when worktree matches passing check');

    fs.writeFileSync(path.join(cleanChild.worktreeDir, 'edited.txt'), 'post-check edit\n', 'utf8');
    await cleanChild.checkWorktreeChange();
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    cleanChild.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'task_complete' });
    advanceBy(SUBMIT_DELAY_MS);
    assert.equal(pasted.length, 1, 'post-check worktree edit still wakes parent as stale');
    const staleEntries = await readEntries(cleanId);
    assert.equal(staleEntries[0]?.stopReason, 'lost');
    assert.match(staleEntries[0]?.text ?? '', /stale after worktree changes/);

    const killedSpawn = await fixture.spawn(fixture.parent, { prompt: 'work before kill' });
    const killedId = String(killedSpawn.body.sessionId);
    const killedChild = fixture.created[1];
    killedChild.transition('first_output');
    killedChild.transition('new_output');
    killedChild.emit('hook-event', { event: 'Stop', payload: { last_assistant_message: 'halfway done' } });
    channelLogs.length = 0;
    pasted.length = 0;
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);

    await killedChild._handlePtyExit(1, null);
    await settleTurns();
    advanceBy(SUBMIT_DELAY_MS);
    const wakingPostsForKill = channelLogs.filter((line) => line.includes(`child ${killedId} toParent`) && line.includes('wakes true'));
    assert.equal(wakingPostsForKill.length, 1, 'a single child kill posts exactly one waking entry');
    const killEntries = await readEntries(killedId);
    assert.equal(killEntries.length, 1, 'parent mailbox receives one end entry, not a state note plus an end note');
    assert.equal(killEntries[0]?.stopReason, 'exited');
    assert.match(killEntries[0]?.text ?? '', /ended: exited by itself/);
    assert.match(killEntries[0]?.text ?? '', /halfway done/, 'single exit entry keeps buffered Stop last_assistant_message');
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);

    const fastExitSpawn = await fixture.spawn(fixture.parent, { prompt: 'fast post-check edit', done: ['script passes'] });
    const fastExitId = String(fastExitSpawn.body.sessionId);
    const fastExitChild = fixture.created[2];
    verification.attachSession(fastExitChild);
    assert.ok(fastExitChild.worktreeDir);
    assert.equal((await fixture.wiring.handle(fastExitChild, 'done', { lines: [{ text: 'script passes', command: 'node check.mjs' }] })).status, 200);
    assert.equal((await fixture.wiring.handle(fastExitChild, 'check', {})).body.passed, true);
    assert.equal((await fixture.wiring.handle(fastExitChild, 'send', { words: ['done'] })).status, 200);
    advanceBy(SUBMIT_DELAY_MS);
    advanceBy(WAKE_TURN_START_TIMEOUT_MS);
    await readEntries(fastExitId);
    pasted.length = 0;

    fs.writeFileSync(path.join(fastExitChild.worktreeDir, 'check.mjs'), 'process.exit(1);\n', 'utf8');
    fastExitChild.transition('first_output');
    fastExitChild.transition('new_output');
    await fastExitChild._handlePtyExit(0, null);
    await waitFor(() => pasted.length === 1, 'post-check edit before watcher debounce still wakes on exit', 5_000);
    advanceBy(SUBMIT_DELAY_MS);
    const fastExitEntries = await readEntries(fastExitId);
    assert.equal(fastExitEntries[0]?.stopReason, 'exited');
    assert.match(fastExitEntries[0]?.text ?? '', /stale after worktree changes/);
  } finally {
    await verification.stop();
    fixture.destroyAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a parent reading without a child argument receives all children with pending news in one call and skips idle children', async () => {
  const fixture = wiringFixture();
  try {
    const firstSpawn = await fixture.spawn(fixture.parent, { prompt: 'task one', name: 'worker-1' });
    const secondSpawn = await fixture.spawn(fixture.parent, { prompt: 'task two', name: 'worker-2' });
    const thirdSpawn = await fixture.spawn(fixture.parent, { prompt: 'task three', name: 'worker-3' });
    assert.equal(firstSpawn.status, 200);
    assert.equal(secondSpawn.status, 200);
    assert.equal(thirdSpawn.status, 200);
    const [firstChild, , thirdChild] = fixture.created;
    assert.ok(firstChild && thirdChild);

    assert.equal((await fixture.wiring.handle(firstChild, 'send', { words: ['first', 'done'] })).status, 200);
    assert.equal((await fixture.wiring.handle(thirdChild, 'send', { words: ['third', 'done'] })).status, 200);

    const batched = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body);
    assert.deepEqual(
      batched.channels.map(({ sessionId, entries }) => [sessionId, entries.map(({ text }) => text)]),
      [
        [firstChild.id, ['first done']],
        [thirdChild.id, ['third done']],
      ],
    );

    const drained = AgentReadReply.parse((await fixture.wiring.handle(fixture.parent, 'read', {})).body);
    assert.deepEqual(drained.channels, [], 'a follow-up read omits children with no pending news');
  } finally {
    fixture.destroyAll();
  }
});
