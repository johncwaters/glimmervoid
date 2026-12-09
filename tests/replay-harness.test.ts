import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { parseRecording, replayDetection, summarize } from '../detection/replay.ts';
import claudeCode from '../session/adapters/claude-code.ts';
import kimi from '../session/adapters/kimi.ts';
import { setCustomAgents } from '../session/adapters/index.ts';
import { CustomAgentDeclaration } from '../shared/contracts/index.ts';
import { Session } from '../session/sessions.ts';
import { STATES } from '../shared/states.ts';
import { replayThroughSession } from './helpers/session-replay.ts';
import { capturingPty } from './helpers/fake-pty.ts';

const FIX = path.join(import.meta.dirname, 'fixtures');
const FAST = { stabilizationMs: 40, conflictWindowMs: 20, dedupWindowMs: 10 };

function load(file: string) {
  return parseRecording(fs.readFileSync(path.join(FIX, file), 'utf8'));
}

test('v2 fixture (complete via Stop): emits working + ready, never awaiting-input', async () => {
  const { version, records } = load('v2-complete-stop.jsonl');
  assert.equal(version, 2);
  const { signals } = await replayDetection(records, FAST);
  const c = summarize(signals);
  assert.ok(c.working >= 1, 'expected working');
  assert.ok(c.ready >= 1, 'expected ready');
  assert.equal(c['awaiting-input'] || 0, 0, 'no false WAITING');
});

test('v2 fixture (running monitor on Stop): the recorded Stop reaches COMPLETE', async (t) => {
  const { version, records } = load('v2-background-monitor-stop.jsonl');
  assert.equal(version, 2);
  const { signals } = await replayDetection(records, FAST);
  assert.ok(signals.some((signal) => signal.signal === 'ready' && signal.source === 'hook'));

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = new Session({ id: 'fixture-monitor', name: 'monitor', path: process.cwd(), statusConflictMs: 20, statusDedupMs: 10 });
  session.state = STATES.RUNNING;
  const stop = records.find((record) => record.type === 'hook' && record.event === 'Stop');
  assert.ok(stop);
  session.ingestHookSignal({ signal: 'ready', source: 'hook', ts: Date.now(), payload: stop.payload });
  t.mock.timers.tick(40);
  assert.equal(session.state, STATES.COMPLETE);
  assert.equal(session.toSnapshot().awaitingBackgroundTasks, false);
  session.destroy();
});

test('v2 fixture (SessionStart clear): the command-relayed reset signal reaches replay', async () => {
  const { records } = load('v2-sessionstart-clear.jsonl');
  const { signals } = await replayDetection(records, FAST);
  assert.deepEqual(signals.map((signal) => signal.signal), ['session-start']);
  const sessionStart = records.find((record) => record.type === 'hook');
  assert.equal(sessionStart?.payload?.source, 'clear');
});

test('v2 fixture (waiting via permission Notification): emits working + awaiting-input, never ready', async () => {
  const { records } = load('v2-waiting-permission.jsonl');
  const { signals } = await replayDetection(records, FAST);
  const c = summarize(signals);
  assert.ok(c.working >= 1, 'expected working');
  assert.ok(c['awaiting-input'] >= 1, 'expected awaiting-input');
  assert.equal(c.ready || 0, 0, 'no false COMPLETE');
});

test('v2 fixture (ExitPlanMode request): awaiting-input reaches the card as a plan prompt', async () => {
  const { records } = load('v2-waiting-plan.jsonl');
  const { signals } = await replayDetection(records, FAST);
  const counts = summarize(signals);
  assert.ok(counts.working >= 1, 'expected working');
  assert.ok(counts['awaiting-input'] >= 1, 'the plan request must reach the card');
  assert.equal(counts.ready || 0, 0, 'a plan request is never a completion');

  const request = records.find((record) => record.type === 'hook');
  assert.equal(claudeCode.hooks.mapSignal(String(request?.event), request?.payload), 'awaiting-input');
  assert.equal(claudeCode.hooks.mapPromptKind(String(request?.event), request?.payload), 'plan');
});

test('v2 fixture (AskUserQuestion answered while the title sits idle): the PostToolUse hook ends WAITING', (t) => {
  const { records } = load('v2-question-answered.jsonl');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = new Session({ id: 'fixture-question', name: 'question', path: process.cwd(), statusConflictMs: 20, statusDedupMs: 10 });
  t.after(() => session.destroy());
  session.state = STATES.RUNNING;
  const transitions: string[] = [];
  session.on('state-change', ({ to }: { to: string }) => transitions.push(to));
  let previousTimestamp = 0;
  for (const record of records) {
    const timestamp = record.ts ?? previousTimestamp;
    t.mock.timers.tick(timestamp - previousTimestamp);
    previousTimestamp = timestamp;
    if (record.type === 'data' && record.data) session._titleSource.feed(record.data);
    if (record.type !== 'hook' || !record.event) continue;
    const signal = claudeCode.hooks.mapSignal(record.event, record.payload);
    if (!signal) continue;
    const promptKind = signal === 'awaiting-input' ? claudeCode.hooks.mapPromptKind(record.event, record.payload) : null;
    const promptToolName = promptKind ? claudeCode.hooks.mapPromptToolName?.(record.event, record.payload) ?? null : null;
    session.ingestHookSignal({ signal, source: 'hook', event: record.event, payload: record.payload, ts: Date.now(), ...(promptKind ? { promptKind } : {}), ...(promptToolName ? { promptToolName } : {}) });
  }
  t.mock.timers.tick(2000);
  assert.deepEqual(transitions, [STATES.WAITING, STATES.RUNNING]);
  assert.equal(session.state, STATES.RUNNING);
});

test('v2 fixture (title ready racing a permission prompt): awaiting-input dominates, no ready', async () => {
  const { records } = load('v2-conflict-title-ready-then-notify.jsonl');
  const { signals } = await replayDetection(records, FAST);
  const c = summarize(signals);
  assert.ok(c['awaiting-input'] >= 1, 'expected awaiting-input');
  assert.equal(c.ready || 0, 0, 'ready must be suppressed by conflict rule');
});

test('two-turn recording: replay counts each turn on the recorded clock, never merges them into one', async () => {
  const twoTurnRecording = [
    JSON.stringify({ type: 'header', version: 2, agent: 'claude-code' }),
    JSON.stringify({ type: 'hook', ts: 1000, event: 'UserPromptSubmit', payload: {} }),
    JSON.stringify({ type: 'hook', ts: 60000, event: 'Stop', payload: {} }),
    JSON.stringify({ type: 'hook', ts: 120000, event: 'UserPromptSubmit', payload: {} }),
    JSON.stringify({ type: 'hook', ts: 180000, event: 'Stop', payload: {} }),
  ].join('\n');
  const { agent, records } = parseRecording(twoTurnRecording);
  const { signals } = await replayDetection(records, { agent });
  assert.deepEqual(signals.map((signal) => signal.signal), ['resume', 'ready', 'resume', 'ready']);
  assert.deepEqual(signals.map((signal) => signal.ts), [1000, 60000, 120000, 180000]);
});

test('codex fixture (approval turn): the recorded sequence replays through the codex adapter', async () => {
  const { version, agent, records } = load('v2-codex-approval-turn.jsonl');
  assert.equal(version, 2);
  assert.equal(agent, 'codex');

  const { signals } = await replayDetection(records, { ...FAST, agent, titleContext: { cwdBasename: 'project' } });
  const order = signals.map((s) => s.signal);
  assert.ok(order.includes('resume'), 'UserPromptSubmit opens the work cycle');
  const awaitingAt = order.indexOf('awaiting-input');
  const readyAt = order.lastIndexOf('ready');
  assert.ok(awaitingAt >= 0, 'the approval must reach the card');
  assert.ok(readyAt > awaitingAt, 'the turn completes only AFTER the approval, never before');
  assert.equal(signals[awaitingAt].source, 'hook', 'PermissionRequest wins the race against the title');
});

test('the same codex recording read with the Claude title glyphs loses the title tier, which is why replay is adapter-aware', async () => {
  const { records } = load('v2-codex-approval-turn.jsonl');

  const titlesOnly = records.filter((r) => r.type === 'data');
  const titleContext = { cwdBasename: 'project' };
  const asCodex = await replayDetection(titlesOnly, { ...FAST, agent: 'codex', titleContext });
  const asClaude = await replayDetection(titlesOnly, { ...FAST, agent: 'claude-code', titleContext });
  const kinds = (r: Awaited<ReturnType<typeof replayDetection>>) => new Set(r.signals.map((s) => s.signal));

  assert.deepEqual([...kinds(asCodex)].sort(), ['awaiting-input', 'ready', 'working']);
  assert.deepEqual([...kinds(asClaude)], ['working']);
});

test('grok fixture replays the live approval race from title WAITING to hook COMPLETE', async () => {
  const { version, agent, records } = load('v2-grok-approval-turn.jsonl');
  assert.equal(version, 2);
  assert.equal(agent, 'grok');
  const { signals } = await replayDetection(records, { ...FAST, agent });
  const order = signals.map((signal) => signal.signal);
  assert.ok(order.includes('resume'), 'UserPromptSubmit opens the work cycle');
  const awaitingAt = order.indexOf('awaiting-input');
  const readyAt = order.lastIndexOf('ready');
  assert.ok(awaitingAt >= 0, 'the approval reaches the card');
  assert.ok(readyAt > awaitingAt, 'Stop(end_turn) completes after approval');
  assert.equal(signals[awaitingAt].source, 'title');
  const authoritativeAwaiting = signals.find((signal, index) =>
    index > awaitingAt && signal.signal === 'awaiting-input' && signal.source === 'hook');
  assert.ok(authoritativeAwaiting, 'the hook supersedes the duplicate title signal');
  assert.equal(authoritativeAwaiting.confidence, 'high');
  assert.equal(signals[readyAt].source, 'hook');
});

test('a config-declared custom agent replays title-only: working, then ready, never awaiting-input', async () => {
  const { version, agent, records } = load('v2-custom-title-only.jsonl');
  assert.equal(version, 2);
  assert.equal(agent, 'my-agent');
  setCustomAgents([CustomAgentDeclaration.parse({ id: 'my-agent', label: 'My Agent', command: 'my-agent' })]);
  try {
    const { signals } = await replayDetection(records, { ...FAST, agent, titleContext: { cwdBasename: 'project' } });
    const counts = summarize(signals);
    assert.ok(counts.working >= 1, 'the spinner titles reach the card');
    assert.ok(counts.ready >= 1, 'the settled cwd-basename title completes the turn');
    assert.equal(counts['awaiting-input'] || 0, 0, 'a title-only adapter never claims awaiting-input');

    const order = signals.map((signal) => signal.signal);
    assert.ok(order.indexOf('ready') > order.indexOf('working'), 'the boot title never fires ready before the first spinner');
    assert.equal(signals.every((signal) => signal.source === 'title'), true, 'a hookless adapter has only the title tier');
  } finally {
    setCustomAgents([]);
  }
});

test('real v1 recordings replay cleanly and never emit awaiting-input (title honest contract)', async () => {
  const v1files = fs.readdirSync(FIX).filter((f) => f.startsWith('v1-') && f.endsWith('.jsonl'));
  assert.ok(v1files.length >= 1, 'expected at least one v1 fixture');
  for (const f of v1files) {
    const { version, records } = load(f);
    assert.equal(version, 1, `${f} should be v1`);
    const { signals } = await replayDetection(records, FAST);
    const c = summarize(signals);
    assert.equal(c['awaiting-input'] || 0, 0, `${f}: title source must never emit awaiting-input`);
  }
});

for (const [fixture, expectedState, expectedNotifications] of [
  ['v2-idle-compaction.jsonl', STATES.COMPLETE, ['complete']],
  ['v2-mid-turn-compaction.jsonl', STATES.RUNNING, []],
] as const) {
  test(`${fixture} replays through the Session without an extra completion cycle`, async (t) => {
    const { records } = load(fixture);
    const { signals } = await replayDetection(records, FAST);
    assert.ok(signals.some((signal) => signal.signal === 'compaction-start'));
    assert.ok(signals.some((signal) => signal.signal === 'compaction-end'));
    const outcome = replayThroughSession(fixture, t);
    for (const { event, source, isCompacting } of outcome.compactingAfterEvent) {
      if (event === 'PreCompact') assert.equal(isCompacting, true);
      if (event === 'PostCompact' || source === 'compact') assert.equal(isCompacting, false);
    }
    assert.equal(outcome.finalState, expectedState);
    assert.deepEqual(outcome.notifications, expectedNotifications);
    assert.equal(outcome.postTurnChecks, expectedNotifications.length);
    if (expectedState === STATES.COMPLETE) assert.deepEqual(outcome.transitions, [STATES.RUNNING, STATES.COMPLETE, STATES.RUNNING, STATES.COMPLETE]);
  });
}

for (const fixture of ['v2-mid-turn-compaction-interrupt.jsonl', 'v2-mid-turn-compaction-then-interrupt.jsonl']) {
  test(`${fixture}: the idle title after an Esc with no Stop completes a turn that auto-compacted`, (t) => {
    const outcome = replayThroughSession(fixture, t);
    assert.deepEqual(outcome.transitions, [STATES.RUNNING, STATES.COMPLETE]);
    assert.deepEqual(outcome.notifications, ['complete']);
  });
}

for (const fixture of ['v2-kimi-approval-turn.jsonl', 'v2-kimi-ask-question.jsonl']) {
  test(`kimi fixture ${fixture}: the prompt reaches the card as awaiting-input before the Stop completes the turn`, async () => {
    const { version, agent, records } = load(fixture);
    assert.equal(version, 2);
    assert.equal(agent, 'kimi');
    const { signals } = await replayDetection(records, { ...FAST, agent });
    const order = signals.map((signal) => signal.signal);
    const awaitingAt = order.indexOf('awaiting-input');
    assert.ok(awaitingAt >= 0, 'the prompt reaches the card');
    assert.ok(order.lastIndexOf('ready') > awaitingAt, 'the Stop completes after the prompt is answered');
  });
}

test('kimi subagent fixture: the subagent Stop inside the open Agent call is dropped and only the main Stop completes the card', (t) => {
  const { agent, records } = load('v2-kimi-subagent.jsonl');
  assert.equal(agent, 'kimi');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = new Session({ id: 'fixture-kimi-subagent', name: 'kimi', path: process.cwd(), agent: 'kimi', statusConflictMs: 20, statusDedupMs: 10 });
  t.after(() => session.destroy());
  session.state = STATES.IDLE;
  const hookStops = records.filter((record) => record.type === 'hook' && record.event === 'stop');
  assert.equal(hookStops.length, 2, 'the recording holds the subagent Stop and the main Stop');
  const completedAfterStop: number[] = [];
  let stopsSeen = 0;
  session.on('state-change', ({ to }) => { if (to === STATES.COMPLETE) completedAfterStop.push(stopsSeen); });
  for (const record of records) {
    if (record.type !== 'hook' || !record.event) continue;
    const payload = kimi.mapHookPayload(record.event, record.payload ?? {});
    const signal = kimi.hooks.mapSignal(record.event, payload);
    if (record.event === 'stop') stopsSeen++;
    if (!signal) continue;
    session.ingestHookSignal({ signal, source: 'hook', event: record.event, payload, ts: Date.now() });
    t.mock.timers.tick(15000);
  }
  assert.deepEqual(completedAfterStop, [2]);
});

for (const endingEvent of ['Interrupt', 'StopFailure']) {
  test(`kimi ${endingEvent} under an open Agent call still completes the card`, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const session = new Session({ id: `kimi-${endingEvent}`, name: 'kimi', path: process.cwd(), agent: 'kimi', statusConflictMs: 20, statusDedupMs: 10 });
    t.after(() => session.destroy());
    session.state = STATES.IDLE;
    const agentCall = { tool_name: 'Agent', tool_call_id: 'tool_1' };
    for (const [event, payload] of [['UserPromptSubmit', {}], ['PreToolUse', agentCall], [endingEvent, {}], ['PostToolUse', agentCall]] as const) {
      const mappedPayload = kimi.mapHookPayload(event, { ...payload });
      const signal = kimi.hooks.mapSignal(event, mappedPayload);
      if (signal) session.ingestHookSignal({ signal, source: 'hook', event, payload: mappedPayload, ts: Date.now() });
      t.mock.timers.tick(15000);
    }
    assert.equal(session.state, STATES.COMPLETE);
  });
}

for (const [hooksReportPrompts, ptyInput, expectedTransitions] of [
  [true, '', [STATES.RUNNING, STATES.IDLE]],
  [false, '', [STATES.RUNNING, STATES.COMPLETE]],
  [true, '\r', [STATES.RUNNING, STATES.COMPLETE]],
  [true, '\x1b\r', [STATES.RUNNING, STATES.IDLE]],
] as const) {
  test(`codex title spin then truncated idle title settles to ${expectedTransitions[1]} when hooks report prompts is ${hooksReportPrompts} and pty input is ${JSON.stringify(ptyInput)}`, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const session = new Session({ id: 'codex-idle-spin', name: 'Video stats review', path: '/worktrees/quiz-shorts-assets-KGJc7E', agent: 'codex', statusConflictMs: 20, statusDedupMs: 10 });
    t.after(() => session.destroy());
    session.state = STATES.IDLE;
    session._applyTitleContext();
    session._hooksReportPrompts = hooksReportPrompts;
    const transitions: string[] = [];
    session.on('state-change', ({ to }) => transitions.push(to));
    const spinnerFrame = String.fromCharCode(0x280b);
    session.ptyProcess = capturingPty([]);
    session._ptyAlive = true;
    if (ptyInput !== '') session.write(ptyInput);

    session._titleSource.feed(`\x1b]0;${spinnerFrame} quiz-shorts-assets-KG...\x07`);
    t.mock.timers.tick(100);
    session._titleSource.feed('\x1b]0;quiz-shorts-assets-KG...\x07');
    t.mock.timers.tick(2000);
    t.mock.timers.tick(100);

    assert.deepEqual(transitions, expectedTransitions);
    assert.notEqual(session.refinedTaskTitle, 'quiz-shorts-assets-KG...');
  });
}

test('v2-late-stop-permission-answered.jsonl: a permission prompt answered after a late Stop ends the turn complete, never waiting', (t) => {
  const outcome = replayThroughSession('v2-late-stop-permission-answered.jsonl', t, { hooksReportPrompts: true });
  assert.equal(outcome.finalState, STATES.COMPLETE);
});

test('idle compaction during a gate-held shell task preserves the hold and completes when the shell TTL expires', (testContext) => {
  testContext.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = new Session({
    id: 'idle-compaction-held-shell-after',
    name: 'claude',
    path: process.cwd(),
    agent: 'claude-code',
    statusConflictMs: 20,
    statusDedupMs: 10,
    shellTaskTtlMs: 10_000,
    gateReleaseSettleMs: 100,
  });
  testContext.after(() => session.destroy());
  session.state = STATES.IDLE;

  const runningShell = [{ id: 'b42g6ih3a', type: 'shell', status: 'running' }];
  let turnEndHeldCount = 0;
  session.on('turn-end-held', () => { turnEndHeldCount += 1; });
  session.ingestHookSignal({ signal: 'resume', source: 'hook', event: 'UserPromptSubmit', payload: { hook_event_name: 'UserPromptSubmit' }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'background-task-launched', source: 'hook', event: 'PostToolUse', payload: { tool_name: 'Bash', tool_input: { command: 'node harness.ts', run_in_background: true }, tool_response: { backgroundTaskId: 'b42g6ih3a' } }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'ready', source: 'hook', event: 'Stop', payload: { hook_event_name: 'Stop', background_tasks: runningShell }, ts: Date.now() });
  assert.equal(session.state, STATES.RUNNING);
  assert.equal(turnEndHeldCount, 1);

  testContext.mock.timers.tick(5_000);
  session._titleSource.feed(`\x1b]0;${String.fromCharCode(0x2802)} Claude Code\x07`);
  session.ingestHookSignal({ signal: 'compaction-start', source: 'hook', event: 'PreCompact', payload: { hook_event_name: 'PreCompact', trigger: 'auto' }, ts: Date.now() });
  testContext.mock.timers.tick(1_000);
  session.ingestHookSignal({ signal: 'subagent-stop', source: 'hook', event: 'SubagentStop', payload: { hook_event_name: 'SubagentStop', agent_id: 'compact-agent', background_tasks: runningShell }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'session-start', source: 'hook', event: 'SessionStart', payload: { hook_event_name: 'SessionStart', source: 'compact' }, ts: Date.now() });
  assert.equal(turnEndHeldCount, 2);
  testContext.mock.timers.tick(500);
  session.ingestHookSignal({ signal: 'compaction-end', source: 'hook', event: 'PostCompact', payload: { hook_event_name: 'PostCompact', trigger: 'auto' }, ts: Date.now() });
  assert.equal(turnEndHeldCount, 2);
  assert.equal(session.state, STATES.RUNNING);

  testContext.mock.timers.tick(4_000);
  assert.equal(session.state, STATES.COMPLETE);
});

test('a finished shell a subagent launched does not hold the turn end for its notification', (testContext) => {
  testContext.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = new Session({
    id: 'subagent-shell-notification',
    name: 'claude',
    path: process.cwd(),
    agent: 'claude-code',
    statusConflictMs: 20,
    statusDedupMs: 10,
    shellTaskTtlMs: 60_000,
    gateReleaseSettleMs: 100,
  });
  testContext.after(() => session.destroy());
  session.state = STATES.IDLE;

  session.ingestHookSignal({ signal: 'resume', source: 'hook', event: 'UserPromptSubmit', payload: { hook_event_name: 'UserPromptSubmit' }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'subagent-start', source: 'hook', event: 'SubagentStart', payload: { hook_event_name: 'SubagentStart', agent_id: 'reviewer-1' }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'background-task-launched', source: 'hook', event: 'PostToolUse', payload: { agent_id: 'reviewer-1', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: true }, tool_response: { backgroundTaskId: 'b1' } }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'subagent-stop', source: 'hook', event: 'SubagentStop', payload: { hook_event_name: 'SubagentStop', agent_id: 'reviewer-1', background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }, ts: Date.now() });
  session.ingestHookSignal({ signal: 'ready', source: 'hook', event: 'Stop', payload: { hook_event_name: 'Stop', background_tasks: [] }, ts: Date.now() });

  testContext.mock.timers.tick(1_000);
  assert.equal(session.state, STATES.COMPLETE);
});

for (const [label, endEvent, sendPreCompact] of [
  ['StopFailure followed by idle compaction', 'StopFailure', true],
  ['SessionStart compact arriving without PreCompact', 'Stop', false],
] as const) {
  test(`idle compaction preserves gate-held shell task for ${label}`, (testContext) => {
    testContext.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const session = new Session({
      id: `idle-compaction-edge-${endEvent}-${sendPreCompact}`,
      name: 'claude',
      path: process.cwd(),
      agent: 'claude-code',
      statusConflictMs: 20,
      statusDedupMs: 10,
      shellTaskTtlMs: 10_000,
      gateReleaseSettleMs: 100,
    });
    testContext.after(() => session.destroy());
    session.state = STATES.IDLE;

    const runningShell = [{ id: 'b1', type: 'shell', status: 'running' }];
    session.ingestHookSignal({ signal: 'resume', source: 'hook', event: 'UserPromptSubmit', payload: { hook_event_name: 'UserPromptSubmit' }, ts: Date.now() });
    session.ingestHookSignal({ signal: 'background-task-launched', source: 'hook', event: 'PostToolUse', payload: { tool_name: 'Bash', tool_input: { command: 'node harness.ts', run_in_background: true }, tool_response: { backgroundTaskId: 'b1' } }, ts: Date.now() });
    session.ingestHookSignal({ signal: 'ready', source: 'hook', event: endEvent, payload: { hook_event_name: endEvent, background_tasks: runningShell }, ts: Date.now() });
    assert.equal(session.state, STATES.RUNNING);

    testContext.mock.timers.tick(5_000);
    if (sendPreCompact) {
      session.ingestHookSignal({ signal: 'compaction-start', source: 'hook', event: 'PreCompact', payload: { hook_event_name: 'PreCompact', trigger: 'auto' }, ts: Date.now() });
    }
    session.ingestHookSignal({ signal: 'session-start', source: 'hook', event: 'SessionStart', payload: { hook_event_name: 'SessionStart', source: 'compact' }, ts: Date.now() });
    assert.equal(session.state, STATES.RUNNING);

    testContext.mock.timers.tick(6_000);
    assert.equal(session.state, STATES.COMPLETE);
  });
}

for (const [label, kind, expectedState] of [
  ['shell task expires during idle compaction', 'shell', STATES.COMPLETE],
  ['subagent expires during idle compaction', 'subagent', STATES.WAITING],
] as const) {
  test(`idle compaction settles immediately when a ${label}`, (testContext) => {
    testContext.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const session = new Session({
      id: `idle-compaction-expired-${kind}`,
      name: 'claude',
      path: process.cwd(),
      agent: 'claude-code',
      statusConflictMs: 20,
      statusDedupMs: 10,
      shellTaskTtlMs: 5_000,
      agentTtlMs: 5_000,
      gateReleaseSettleMs: 100,
    });
    testContext.after(() => session.destroy());
    session.state = STATES.IDLE;

    session.ingestHookSignal({ signal: 'resume', source: 'hook', event: 'UserPromptSubmit', payload: { hook_event_name: 'UserPromptSubmit' }, ts: Date.now() });
    if (kind === 'shell') {
      session.ingestHookSignal({ signal: 'background-task-launched', source: 'hook', event: 'PostToolUse', payload: { tool_name: 'Bash', tool_input: { command: 'node harness.ts', run_in_background: true }, tool_response: { backgroundTaskId: 'b1' } }, ts: Date.now() });
      session.ingestHookSignal({ signal: 'ready', source: 'hook', event: 'Stop', payload: { hook_event_name: 'Stop', background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }, ts: Date.now() });
    }
    if (kind === 'subagent') {
      session.ingestHookSignal({ signal: 'subagent-start', source: 'hook', event: 'SubagentStart', payload: { hook_event_name: 'SubagentStart', agent_id: 'sub-1' }, ts: Date.now() });
      session.ingestHookSignal({ signal: 'ready', source: 'hook', event: 'Stop', payload: { hook_event_name: 'Stop' }, ts: Date.now() });
    }
    assert.equal(session.state, STATES.RUNNING);

    testContext.mock.timers.tick(3_000);
    session._titleSource.feed(`\x1b]0;${String.fromCharCode(0x2802)} Claude Code\x07`);
    session.ingestHookSignal({ signal: 'compaction-start', source: 'hook', event: 'PreCompact', payload: { hook_event_name: 'PreCompact', trigger: 'auto' }, ts: Date.now() });
    testContext.mock.timers.tick(3_000);
    session.ingestHookSignal({ signal: 'session-start', source: 'hook', event: 'SessionStart', payload: { hook_event_name: 'SessionStart', source: 'compact' }, ts: Date.now() });
    assert.equal(session.state, expectedState);
  });
}
