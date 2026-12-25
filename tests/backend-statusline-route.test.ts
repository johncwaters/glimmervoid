import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import type { Session } from '../session/sessions.ts';
import { createAgentIngressApp } from '../server/backend/backend-http.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { closeSocket, dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import { createUsageWiring } from '../server/usage/usage-wiring.ts';
import { agentIngressBase, settleBackendShutdown, usageLane } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';
import { appendClaudeReply } from './helpers/usage-transcripts.ts';

const SESSION_ID = 'statusline-session';

interface StatuslineContext {
  tmpDir: string;
  prevEnv: string | undefined;
  server: Server;
  backend: Backend;
  base: string;
  session: Session;
  token: string;
}

const booted: { context: StatuslineContext | null } = { context: null };

function ctx(): StatuslineContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function payload({ five = 12, seven = 68.4, cost = 1.5, resetsAt = 1_900_003_600 } = {}) {
  return {
    session_id: 'c1c1c1c1-2222-4333-8444-555555555555',
    transcript_path: 'C:/fixture/transcript.jsonl',
    cwd: 'C:/fixture/repo',
    model: { id: 'claude-opus-4-5', display_name: 'Opus 4.5' },
    cost: { total_cost_usd: cost },
    context_window: { used_percentage: 40 },
    rate_limits: {
      five_hour: { used_percentage: five, resets_at: resetsAt },
      seven_day: { used_percentage: seven, resets_at: 1_900_400_000 },
    },
  };
}

function postStatusline(body: unknown, hookToken = ctx().token): Promise<Response> {
  const url = `${ctx().base}/hook/${SESSION_ID}/statusline?t=${encodeURIComponent(hookToken)}`;
  return fetch(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

function limitReadings({ filePath = null, nowFn, broadcast = () => {} }: { filePath?: string | null; nowFn: () => number; broadcast?: (message: Record<string, unknown>) => void }) {
  return createUsageWiring({ config: {}, planLimitsPath: filePath, storeFolder: path.join(ctx().tmpDir, 'usage-scan'), nowFn, broadcast });
}

function storedLimits() {
  return usageLane(ctx().backend).getPlanLimitsMessage();
}

function storedFiveHourPct(): number | null {
  const stored = storedLimits();
  assert.ok(stored, 'there is a stored snapshot');
  assert.ok(stored.fiveHour, 'the snapshot carries a five-hour window');
  return stored.fiveHour.pct;
}

test.before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-statusline-route-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    projects: [{ id: SESSION_ID, name: 'statusline', path: projectDir }],
    repoRoots: [],
    autoResume: false,
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = cfgPath;

  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);

  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the boot loop created the configured session');

  session._hooks.inject();
  const token = session._hooks.token();
  assert.ok(token, 'hook injection produced a token');

  booted.context = { tmpDir, prevEnv, server, backend, base: await agentIngressBase(backend), session, token };
});

test.after(async () => {
  if (!booted.context) return;
  const { backend, server, prevEnv, tmpDir } = booted.context;
  await settleBackendShutdown(backend);
  server.closeAllConnections();
  await closeServer(server);
  if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a bad token is refused 403 and stores nothing', async () => {
  const res = await postStatusline(payload(), 'not-the-token');
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'bad-token');
  assert.equal(storedLimits(), null, 'a refused callback never reaches the lane');
});

test('a missing token is refused and stores nothing', async () => {
  const res = await fetch(`${ctx().base}/hook/${SESSION_ID}/statusline`, {
    method: 'POST',
    body: JSON.stringify(payload()),
    headers: { 'content-type': 'application/json' },
  });
  assert.notEqual(res.status, 200);
  assert.equal(storedLimits(), null);
});

test('an unknown session is 404, exactly as for any other event', async () => {
  const { base, token } = ctx();
  const res = await fetch(`${base}/hook/no-such-session/statusline?t=${token}`, {
    method: 'POST',
    body: JSON.stringify(payload()),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.reason, 'unknown-session');
});

test('an accepted callback stores the plan limits and answers an empty body', async () => {
  const { session } = ctx();
  const stateBefore = session.state;
  const res = await postStatusline(payload({ five: 21.5 }));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');

  const stored = storedLimits();
  assert.ok(stored, 'the lane stored the snapshot');
  assert.ok(stored.fiveHour, 'the snapshot carries a five-hour window');
  assert.ok(stored.sevenDay, 'the snapshot carries a seven-day window');
  assert.equal(stored.type, 'plan-limits');
  assert.equal(stored.source, 'statusline');
  assert.equal(stored.fiveHour.pct, 21.5);
  assert.equal(stored.sevenDay.pct, 68.4);
  assert.equal(stored.fiveHour.resetsAtMs, 1_900_003_600_000, 'seconds became ms');

  assert.equal(session.state, stateBefore);
});

test('the request payload reaches the router, not an empty object', async () => {
  const routedPayloads: unknown[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: (input) => { routedPayloads.push(input.payload); return { status: 200, reason: 'ok' }; } },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    logger: { warn: () => {} },
  });
  const server = http.createServer(app);
  await listenOnLoopback(server);
  try {
    const res = await fetch(`http://127.0.0.1:${boundPort(server)}/hook/${SESSION_ID}/notification`, {
      method: 'POST',
      body: JSON.stringify({ notification_type: 'permission_prompt' }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 200);
    await res.text();
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }
  assert.deepEqual(routedPayloads, [{ notification_type: 'permission_prompt' }]);
});

test('the stored snapshot keeps nothing but the numbers', async () => {
  await postStatusline(payload({ five: 22.5 }));
  const stored = storedLimits();
  assert.ok(stored, 'there is a snapshot to inspect');
  const serialized = JSON.stringify(stored);
  assert.equal(serialized.includes('transcript'), false);
  assert.equal(serialized.includes('C:/fixture'), false);
  assert.equal(serialized.includes('Opus'), false);
});

test('the freshest payload wins', async () => {
  await postStatusline(payload({ five: 30 }));
  assert.equal(storedFiveHourPct(), 30);
  await postStatusline(payload({ five: 44.4 }));
  assert.equal(storedFiveHourPct(), 44.4);
});

test('a malformed body is tolerated: the route answers and the snapshot survives', async () => {
  const { base, token } = ctx();
  await postStatusline(payload({ five: 55 }));
  const res = await fetch(`${base}/hook/${SESSION_ID}/statusline?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    body: '{ not json',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.status, 200);
  assert.equal(storedFiveHourPct(), 55, 'garbage does not blank a good snapshot');
});

test('a status line refresh broadcasts the session meter only when a field changes, and a new dashboard gets the latest on connect', async () => {
  const dash = await dashboardClient(boundPort(ctx().server));
  const control = await openRecordingSocket<{ type?: string; effort?: string }>(dash);
  const refresh = {
    ...payload(),
    effort: { level: 'medium' },
    output_style: { name: 'Explanatory' },
    context_window: { context_window_size: 1_000_000, current_usage: { input_tokens: 2, output_tokens: 6, cache_creation_input_tokens: 11_128, cache_read_input_tokens: 27_580 } },
  };
  await postStatusline({ ...refresh, effort: { level: 'low' } });
  await waitForMessage(control.received, (frame) => frame.type === 'session-meter' && frame.effort === 'low', 'the first meter');
  const framesBeforeRefresh = control.received.length;
  await postStatusline(refresh);
  await postStatusline(refresh);
  await postStatusline({ ...refresh, effort: { level: 'high' } });
  await waitForMessage(control.received, (frame) => frame.type === 'session-meter' && frame.effort === 'high', 'the changed meter');
  await closeSocket(control.ws);
  const metersAfterRefresh = control.received.slice(framesBeforeRefresh).filter((frame) => frame.type === 'session-meter');
  assert.deepEqual(metersAfterRefresh.map((frame) => frame.effort), ['medium', 'high']);

  const reconnected = await openRecordingSocket<{ type?: string }>(dash);
  const replayed = await waitForMessage(reconnected.received, (frame) => frame.type === 'session-meter', 'the replayed meter');
  await closeSocket(reconnected.ws);
  const { ts: _ts, callCostUSD: _callCostUSD, seq: _seq, ...meter } = replayed as Record<string, unknown>;
  assert.deepEqual(meter, { type: 'session-meter', id: SESSION_ID, model: 'Opus 4.5', effort: 'high', contextTokens: 38_710, contextWindow: 1_000_000, outputStyle: 'Explanatory' });
});

test('a startup payload (no rate_limits) is accepted and changes no snapshot', async () => {
  await postStatusline(payload({ five: 66 }));
  const res = await postStatusline({ session_id: 'c1', cost: { total_cost_usd: 0.5 } });
  assert.equal(res.status, 200);
  assert.equal(storedFiveHourPct(), 66);
});

test('an unchanged reading reaches the page again once a minute, and an idle redraw never refreshes or replaces a newer one', () => {
  let nowMs = 1_900_000_000_000;
  const sent: Record<string, unknown>[] = [];
  const usage = limitReadings({ nowFn: () => nowMs, broadcast: (message) => { if (message.type === 'account-plan-limits') sent.push(message); } });
  usage.ingestStatusline(payload({ five: 40, cost: 1 }), 'idle-session');
  nowMs += 30_000;
  usage.ingestStatusline(payload({ five: 40, cost: 2 }), 'busy-session');
  assert.equal(sent.length, 1);
  nowMs += 30_000;
  usage.ingestStatusline(payload({ five: 40, cost: 3 }), 'busy-session');
  assert.deepEqual(sent.map((message) => message.ts), [nowMs - 60_000, nowMs]);

  nowMs += 60_000;
  usage.ingestStatusline(payload({ five: 55, cost: 4 }), 'busy-session');
  nowMs += 60_000;
  const { five_hour: _droppedAtReset, ...weeklyOnly } = payload().rate_limits;
  usage.ingestStatusline(payload({ five: 40, cost: 1 }), 'idle-session');
  usage.ingestStatusline(payload({ five: 40, cost: 0 }), 'idle-session');
  assert.equal(usage.getPlanLimitsMessage()?.fiveHour?.pct, 55, 'a /clear sets the cost to 0 and is still a repeat');
  usage.ingestStatusline({ ...payload({ cost: 0 }), rate_limits: weeklyOnly }, 'idle-session');
  assert.equal(sent.length, 3);

  const antigravityPost = (remainingFraction: number, agentState: string) => ({ agent_state: agentState, quota: { 'gemini-weekly': { remaining_fraction: remainingFraction, reset_time: '2030-03-20T00:00:00Z' } } });
  usage.ingestStatusline(antigravityPost(0.8, 'idle'), 'idle-session');
  usage.ingestStatusline(antigravityPost(0.1, 'working'), 'busy-session');
  nowMs += 60_000;
  usage.ingestStatusline(antigravityPost(0.8, 'idle'), 'idle-session');
  assert.equal(usage.getPlanLimitsMessage('antigravity')?.sevenDay?.pct, 90);
});

test('limits and their history come back after a restart, and a new window starts its history over', async () => {
  const filePath = path.join(ctx().tmpDir, 'restart', 'usage-plan-limits.json');
  let nowMs = 1_900_000_000_000;
  const beforeRestart = limitReadings({ filePath, nowFn: () => nowMs });
  beforeRestart.ingestStatusline(payload({ five: 10, cost: 1 }), SESSION_ID);
  nowMs += 600_000;
  beforeRestart.ingestStatusline(payload({ five: 20, cost: 2 }), SESSION_ID);
  await beforeRestart.stop();

  const afterRestart = limitReadings({ filePath, nowFn: () => nowMs });
  nowMs += 600_000;
  afterRestart.ingestStatusline(payload({ five: 30, cost: 3 }), SESSION_ID);
  await afterRestart.stop();
  assert.deepEqual(afterRestart.getAccountPlanLimitsMessages()[0]?.fiveHour?.history?.map(([, pct]) => pct), [10, 20, 30]);

  nowMs = 1_900_003_700_000;
  const inNextWindow = limitReadings({ filePath, nowFn: () => nowMs });
  inNextWindow.ingestStatusline(payload({ five: 2, cost: 4, resetsAt: 1_900_021_600 }), SESSION_ID);
  await inNextWindow.stop();
  assert.deepEqual(inNextWindow.getAccountPlanLimitsMessages()[0]?.fiveHour?.history, [[nowMs, 2]]);
});

test('a reading saved while the clock ran ahead does not block current ones after a restart', async () => {
  const filePath = path.join(ctx().tmpDir, 'clock', 'usage-plan-limits.json');
  const clockAhead = limitReadings({ filePath, nowFn: () => 1_900_002_000_000 });
  clockAhead.ingestStatusline(payload({ five: 10, cost: 1 }), SESSION_ID);
  await clockAhead.stop();
  const clockCorrected = limitReadings({ filePath, nowFn: () => 1_900_000_000_000 });
  await clockCorrected.start();
  clockCorrected.ingestStatusline(payload({ five: 90, cost: 2 }), SESSION_ID);
  await clockCorrected.stop();
  assert.equal(clockCorrected.getPlanLimitsMessage()?.fiveHour?.pct, 90);
});

test('a Codex account keeps every limit it reported when only one reports after a restart', async (t) => {
  const poolsFolder = path.join(ctx().tmpDir, 'codex-pools');
  t.after(isolateTranscriptHomes(poolsFolder));
  const threadId = '11111111-2222-4333-8444-555555555555';
  const startedAtMs = Date.now() - 60_000;
  const rolloutFolder = path.join(process.env.CODEX_HOME ?? poolsFolder, 'sessions', '2026', '12', '21');
  fs.mkdirSync(rolloutFolder, { recursive: true });
  const reportLimit = (limitId: string, usedPercent: number, atMs: number) => {
    const weekly = { used_percent: usedPercent, window_minutes: 10_080, resets_at: Math.floor(startedAtMs / 1000) + 300_000 };
    const line = { timestamp: new Date(atMs).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { limit_id: limitId, primary: weekly, secondary: null } } };
    fs.appendFileSync(path.join(rolloutFolder, `rollout-2026-12-21T00-00-00-${threadId}.jsonl`), `${JSON.stringify(line)}\n`);
  };
  const startCodexUsage = async (accountInUseSinceMs: number) => {
    const codexSession = { id: 'codex', agentId: 'codex', hasLivePty: true, resumeSessionId: threadId, accountIdInUse: null, accountInUseSinceMs };
    const usage = createUsageWiring({ config: {}, planLimitsPath: path.join(poolsFolder, 'usage-plan-limits.json'), storeFolder: path.join(poolsFolder, 'usage-scan'), sessions: new Map([['codex', codexSession]]) });
    await usage.start();
    const reading = usage.getAccountPlanLimitsMessages()[0];
    assert.ok(reading && 'buckets' in reading && reading.buckets, 'the account reports more than one limit');
    const pctByLimit = Object.fromEntries(reading.buckets.map((bucket) => [bucket.id, bucket.sevenDay?.pct]));
    await usage.stop();
    return pctByLimit;
  };

  reportLimit('codex', 20, startedAtMs);
  reportLimit('spark', 95, startedAtMs + 1000);
  assert.deepEqual(await startCodexUsage(startedAtMs - 1000), { codex: 20, spark: 95 });
  reportLimit('codex', 21, startedAtMs + 30_000);
  assert.deepEqual(await startCodexUsage(startedAtMs + 20_000), { codex: 21, spark: 95 });
});

test('usage reports asked just before and just after a settings change carry numbers, not an error', async (t) => {
  const settingsFolder = path.join(ctx().tmpDir, 'usage-settings');
  t.after(isolateTranscriptHomes(settingsFolder));
  const config = { usage: { budget: { dailyUsd: 10 } } };
  const usage = createUsageWiring({ config, storeFolder: path.join(settingsFolder, 'usage-scan') });
  await usage.start();
  const askedBefore = usage.requestReport();
  await setImmediate();
  config.usage.budget.dailyUsd = 20;
  usage.restartIfConfigChanged();
  const reports = await Promise.all([askedBefore, usage.requestReport()]);
  await usage.stop();
  assert.deepEqual(reports.map((report) => report.error), [null, null]);
  assert.partialDeepStrictEqual(reports[1], { budget: { dailyUsd: 20 } });
});

test('one pass is enough to pause sessions over budget, even when the scan store cannot be kept on disk and a project folder cannot be read', async (t) => {
  const usageFolder = path.join(ctx().tmpDir, 'usage-budget');
  t.after(isolateTranscriptHomes(usageFolder));
  const projectsFolder = path.join(process.env.CLAUDE_CONFIG_DIR ?? usageFolder, 'projects');
  const unreadableProject = path.join(projectsFolder, '-unreadable');
  const storeFolder = path.join(usageFolder, 'usage-scan');
  fs.writeFileSync(storeFolder, 'a file where the store folder belongs');
  appendClaudeReply(path.join(projectsFolder, '-spent', 'spent.jsonl'), 'spent', Date.now(), 5);
  fs.mkdirSync(unreadableProject);
  fs.chmodSync(unreadableProject, 0o000);
  t.after(() => fs.chmodSync(unreadableProject, 0o700));
  const holdPhases: string[] = [];
  const usage = createUsageWiring({
    config: { usage: { budget: { dailyUsd: 1, pauseAtLimit: true } } },
    storeFolder,
    budgetStatePath: path.join(usageFolder, 'usage-budget-state.json'),
    onBudgetHold: (phase) => { holdPhases.push(phase); return []; },
  });
  await usage.start();
  await usage.stop();
  assert.deepEqual(holdPhases, ['start']);
});
