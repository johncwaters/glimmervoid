import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { runAgentApiCli } from '../server/agent-api-cli.ts';
import { createAgentIngressApp } from '../server/backend/backend-http.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createSpawnGate } from '../server/spawn-gate.ts';
import { getAdapter } from '../session/adapters/index.ts';
import { HOOK_URL_ENV } from '../session/core/hook-relay-core.ts';
import { main as runHookRelay } from '../session/hook-relay.ts';
import { Session } from '../session/sessions.ts';
import { AGENT_URL_ENV, AgentReadReply, CONVERSATION_PERMISSION_HOOK_EVENT } from '../shared/contracts/session.ts';
import { STATES } from '../shared/states.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { recordingSessionFactory } from './helpers/fake-session.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

function heldAskIdOf(session: Session): string {
  return session._conversationApproval?.requestId ?? '';
}

test('a parent reads and answers held child questions through the agent API or releases them to the operator', async (context) => {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-question-relay-'));
  const factory = recordingSessionFactory();
  const parentWrites: string[] = [];
  const parent = factory.makeSession({ id: 'parent', name: 'parent', path: projectPath });
  parent.transition('user_start');
  parent.transition('spawn_success', { spawnCwdExists: true });
  parent.transition('first_output');
  parent.ptyProcess = capturingPty(parentWrites);
  parent._ptyAlive = true;
  const agentSessions = new Map<string, Session>();
  const wiring = createAgentApiWiring({
    config: DEFAULT_CONFIG,
    agentSessions,
    listAllSessions: () => factory.created,
    listBoardSessions: () => factory.created,
    makeSession: (project, _config, overrides) => factory.makeSession({
      ...project,
      spawnCommand: { path: process.execPath, kind: 'exe' },
      ...overrides,
    }),
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: createSpawnGate(),
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
  });
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: (id) => factory.created.find((session) => session.id === id) ?? null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    getAgentApi: () => wiring,
  });
  const server = http.createServer(app);
  const previousAgentUrl = process.env[AGENT_URL_ENV];
  try {
    await listenOnLoopback(server);
    const base = `http://127.0.0.1:${boundPort(server)}`;
    const post = (verb: string, body: object) => fetch(`${base}/agent/${parent.id}/${verb}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${parent.agentToken}` },
      body: JSON.stringify(body),
    });
    const spawned = await post('spawn', { prompt: 'Choose the store', name: 'storage' });
    assert.equal(spawned.status, 200);
    const child = [...agentSessions.values()][0];
    assert.ok(child);
    assert.equal(child.holdConversationPermission({ tool_name: 'Bash', tool_input: { command: 'pwd' } }, new AbortController().signal), null);
    child.transition('first_output');
    child.transition('new_output');
    const questions = [
      { question: 'Which store?', options: [{ label: 'sqlite' }, { label: 'postgres' }] },
      { question: 'Add an index?', options: [{ label: 'yes' }, { label: 'no' }] },
    ];
    const payload = { tool_name: 'AskUserQuestion', tool_input: { questions } };
    const replacedAsk = new AbortController();
    const replaced = child.holdConversationPermission(payload, replacedAsk.signal);
    assert.ok(replaced);
    const replacedAskId = child._conversationApproval?.requestId;
    assert.ok(replacedAskId);
    replacedAsk.abort();
    assert.equal(await replaced, null);
    const held = child.holdConversationPermission(payload, new AbortController().signal);
    assert.ok(held);
    const askId = child._conversationApproval?.requestId;
    assert.ok(askId);
    assert.notEqual(askId, replacedAskId);
    assert.match(parentWrites.join(''), new RegExp(`glimmervoid read ${child.id}`));
    child.transition('prompt_detected');
    const read = await post('read', { child: child.id });
    assert.equal(read.status, 200);
    const entries = AgentReadReply.parse(await read.json()).channels[0].entries;
    for (const staleRequest of [
      { child: child.id, ask: replacedAskId, answers: { 'Which store?': 'sqlite', 'Add an index?': 'yes' } },
      { child: child.id, ask: replacedAskId, toOperator: true },
      { child: child.id, answers: { 'Which store?': 'sqlite', 'Add an index?': 'yes' } },
    ]) {
      const refused = await post('answer', staleRequest);
      assert.notEqual(refused.status, 200);
      assert.equal(child._conversationApproval?.requestId, askId);
    }
    assert.equal(entries.length, 2);
    assert.equal(entries[1].from, 'glimmervoid');
    assert.equal(entries[1].text, [
      `${child.name} asks:`,
      '1. Which store? [sqlite | postgres]',
      '2. Add an index? [yes | no]',
      `Answer: glimmervoid answer ${child.id} ${askId} '{"Which store?":"sqlite","Add an index?":"yes"}'`,
      `Or pass it to the operator: glimmervoid answer ${child.id} ${askId} --operator`,
    ].join('\n'));
    for (const answers of [
      { 'Wrong question': 'sqlite', 'Add an index?': 'yes' },
      { 'Which store?': 'sqlite' },
    ]) {
      const refused = await post('answer', { child: child.id, ask: askId, answers });
      assert.equal(refused.status, 409);
      const refusal = await refused.json();
      assert.match(refusal.error, /Which store\?/);
      assert.match(refusal.error, /Add an index\?/);
      assert.equal(child._conversationApproval?.kind, 'question');
    }
    const stranger = factory.makeSession({ id: 'stranger', name: 'stranger', path: projectPath });
    const unowned = await wiring.handle(stranger, 'answer', { child: child.id, ask: askId, toOperator: true });
    assert.equal(unowned.status, 404);
    process.env[AGENT_URL_ENV] = `${base}/agent/${parent.id}?t=${parent.agentToken}`;
    context.mock.method(console, 'log', () => {});
    const answers = { 'Which store?': 'postgres', 'Add an index?': 'no' };
    assert.equal(await runAgentApiCli(['answer', child.id, askId, JSON.stringify(answers)]), 0);
    assert.deepEqual(await held, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { questions, answers } },
      },
    });
    assert.equal(child._conversationApproval, null);
    child.transition('new_output');
    const handedOff = child.holdConversationPermission(payload, new AbortController().signal);
    assert.ok(handedOff);
    assert.equal(await runAgentApiCli(['answer', child.name, heldAskIdOf(child), '--operator']), 0);
    assert.equal(await handedOff, null);
    assert.equal(child._conversationApproval, null);
    child.ingestHookSignal({ signal: 'awaiting-input', source: 'hook', ts: Date.now(), promptKind: 'permission', promptToolName: 'AskUserQuestion' });
    assert.equal(child.state, STATES.WAITING);
    const operatorRead = await post('read', { child: child.id });
    const operatorNotes = AgentReadReply.parse(await operatorRead.json()).channels[0].entries;
    assert.ok(operatorNotes.some((entry) => entry.text.includes('its card is flagged for the operator')));
    child.transition('new_output');
    child.transition('prompt_detected');
    assert.equal(child.state, STATES.WAITING);
    const heldAfterWaiting = child.holdConversationPermission(payload, new AbortController().signal);
    assert.ok(heldAfterWaiting);
    const waitingFirstRead = await post('read', { child: child.id });
    const waitingFirstNotes = AgentReadReply.parse(await waitingFirstRead.json()).channels[0].entries;
    assert.deepEqual(waitingFirstNotes.map((entry) => entry.text.split('\n')[0]), [`${child.name} asks:`]);
    assert.equal(await runAgentApiCli(['answer', child.id, heldAskIdOf(child), '--operator']), 0);
    assert.equal(await heldAfterWaiting, null);
    const tooManyQuestions = [1, 2, 3, 4, 5].map((number) => ({ question: `Question ${number}?`, options: [{ label: 'yes' }, { label: 'no' }] }));
    const heldUnparsed = child.holdConversationPermission({ tool_name: 'AskUserQuestion', tool_input: { questions: tooManyQuestions } }, new AbortController().signal);
    assert.ok(heldUnparsed);
    const unparsedRead = await post('read', { child: child.id });
    const unparsedNote = AgentReadReply.parse(await unparsedRead.json()).channels[0].entries[0].text;
    assert.doesNotMatch(unparsedNote, /Answer:/);
    const unparsedAskId = heldAskIdOf(child);
    assert.match(unparsedNote, new RegExp(`glimmervoid answer ${child.id} ${unparsedAskId} --operator`));
    const unparsedRefused = await post('answer', { child: child.id, ask: unparsedAskId, answers: { 'Question 1?': 'yes' } });
    assert.equal(unparsedRefused.status, 409);
    assert.match((await unparsedRefused.json()).error, /toOperator set/);
    assert.equal(await runAgentApiCli(['answer', child.id, unparsedAskId, '--operator']), 0);
    assert.equal(await heldUnparsed, null);
    assert.equal(parent.holdConversationPermission(payload, new AbortController().signal), null);
    assert.equal(parent.releaseQuestionHold('missing'), false);
  } finally {
    if (previousAgentUrl === undefined) delete process.env[AGENT_URL_ENV];
    if (previousAgentUrl !== undefined) process.env[AGENT_URL_ENV] = previousAgentUrl;
    for (const session of factory.created) session.destroy();
    server.closeAllConnections();
    await closeServer(server);
    fs.rmSync(projectPath, { recursive: true, force: true });
  }
});

function recordedQuestionPayload(fixtureName: string, recordedEvent: string): Record<string, unknown> {
  const records = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', fixtureName), 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  const questionRecord = records.find((record) => record.type === 'hook' && record.event === recordedEvent && JSON.stringify(record.payload).includes('"questions"'));
  assert.ok(questionRecord, `${fixtureName} records a ${recordedEvent} question`);
  return questionRecord.payload;
}

function answeredDenial(reason: string): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

const CODEX_FREE_TEXT_QUESTION_INPUT = { questions: [{ header: 'README', id: 'readme_title', question: 'What should the README title be?', options: null }] };

const RECORDED_QUESTION_BY_AGENT: { agent: string; variant?: string; fixture: string; event: string; toolInput?: Record<string, unknown>; answers: Record<string, string>; replyOf: (reason: string) => Record<string, unknown> }[] = [
  { agent: 'codex', fixture: 'v2-codex-request-user-input.jsonl', event: 'pretooluse', answers: { 'Should the README be short or long?': 'short' }, replyOf: answeredDenial },
  { agent: 'codex', variant: ' free-text', fixture: 'v2-codex-request-user-input.jsonl', event: 'pretooluse', toolInput: CODEX_FREE_TEXT_QUESTION_INPUT, answers: { 'What should the README title be?': 'Glimmervoid in two lines' }, replyOf: answeredDenial },
  { agent: 'antigravity', fixture: 'v2-antigravity-ask-question.jsonl', event: 'pretooluse-question', answers: { 'Do you prefer red or blue?': 'Blue' }, replyOf: (reason: string) => ({ decision: 'deny', reason }) },
  { agent: 'kimi', fixture: 'v2-kimi-ask-question.jsonl', event: 'pretooluse', answers: { 'Do you prefer red or blue?': 'Blue' }, replyOf: answeredDenial },
  { agent: 'opencode', fixture: 'v2-opencode-ask-question.jsonl', event: 'pretooluse-question', answers: { 'Which color do you prefer?': 'Blue' }, replyOf: answeredDenial },
  { agent: 'pi', fixture: 'v2-pi-ask-question.jsonl', event: 'pretooluse-question', answers: { 'Do you prefer red or blue?': 'Blue' }, replyOf: answeredDenial },
];

for (const { agent, variant = '', fixture, event, toolInput, answers, replyOf } of RECORDED_QUESTION_BY_AGENT) {
  test(`a child on ${agent} has its recorded${variant} question held on its hook, relayed to the parent, and answered by the parent in what the hook relay prints`, async (context) => {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-question-relay-'));
    const factory = recordingSessionFactory();
    const parent = factory.makeSession({ id: 'parent', name: 'parent', path: projectPath });
    parent.transition('user_start');
    parent.transition('spawn_success', { spawnCwdExists: true });
    parent.transition('first_output');
    parent.ptyProcess = capturingPty([]);
    parent._ptyAlive = true;
    const agentSessions = new Map<string, Session>();
    const wiring = createAgentApiWiring({
      config: DEFAULT_CONFIG,
      agentSessions,
      listAllSessions: () => factory.created,
      listBoardSessions: () => factory.created,
      makeSession: (project, _config, overrides) => factory.makeSession({ ...project, spawnCommand: { path: process.execPath, kind: 'exe' }, ...overrides }),
      wireSessionEvents: () => {},
      closeSessionDataClients: () => {},
      broadcastControl: () => {},
      spawnGate: createSpawnGate(),
      sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    });
    const enrichPayload = getAdapter(agent)?.hooks?.createPayloadEnricher?.() ?? ((_event: string, payload: Record<string, unknown>) => payload);
    const app = createAgentIngressApp({
      allowedHosts: [],
      hookRouter: { handle: () => ({ status: 200, reason: 'ok' }), enrich: async ({ event: hookEvent, payload }) => enrichPayload(hookEvent, payload) },
      getSession: (id) => factory.created.find((session) => session.id === id) ?? null,
      getUsage: () => ({ ingestStatusline: () => {} }),
      getAgentApi: () => wiring,
    });
    const server = http.createServer(app);
    const previousAgentUrl = process.env[AGENT_URL_ENV];
    try {
      await listenOnLoopback(server);
      const base = `http://127.0.0.1:${boundPort(server)}`;
      const spawned = await fetch(`${base}/agent/${parent.id}/spawn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${parent.agentToken}` },
        body: JSON.stringify({ prompt: 'Pick a color', name: `${agent}-child`, agent }),
      });
      assert.equal(spawned.status, 200);
      const child = [...agentSessions.values()][0];
      assert.ok(child);
      assert.equal(child.agentId, agent);
      const relayedText: string[] = [];
      const relayed = runHookRelay(
        [CONVERSATION_PERMISSION_HOOK_EVENT],
        Readable.from([Buffer.from(JSON.stringify({ ...recordedQuestionPayload(fixture, event), ...(toolInput ? { tool_input: toolInput } : {}) }), 'utf8')]),
        { [HOOK_URL_ENV]: `${base}/hook/${child.id}` },
        { write: (text: string) => relayedText.push(text) },
      );
      for (let attempt = 0; attempt < 100 && child._conversationApproval === null; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      const askId = heldAskIdOf(child);
      assert.ok(askId, `the ${agent} question is held for the parent`);
      assert.deepEqual(child._conversationApproval?.questions?.map((question) => question.question), Object.keys(answers), `the ${agent}${variant} question texts reach the parent`);
      process.env[AGENT_URL_ENV] = `${base}/agent/${parent.id}?t=${parent.agentToken}`;
      context.mock.method(console, 'log', () => {});
      assert.equal(await runAgentApiCli(['answer', child.id, askId, JSON.stringify(answers)]), 0);
      const answeredText = Object.entries(answers).map(([question, answer]) => `${question} = ${answer}`).join('; ');
      const expectedReply = replyOf(`Answered in Glimmervoid: ${answeredText}. Take these as the answers and continue without asking again.`);
      assert.equal((await relayed).reason, 'status-200');
      assert.deepEqual(JSON.parse(relayedText.join('') || 'null'), expectedReply, `the ${agent} hook reply carries the parent's answers`);
      assert.equal(child._conversationApproval, null);
    } finally {
      if (previousAgentUrl === undefined) delete process.env[AGENT_URL_ENV];
      if (previousAgentUrl !== undefined) process.env[AGENT_URL_ENV] = previousAgentUrl;
      for (const session of factory.created) session.destroy();
      server.closeAllConnections();
      await closeServer(server);
      fs.rmSync(projectPath, { recursive: true, force: true });
    }
  });
}

test('a Kimi child question still unanswered near the Kimi hook cap is re-asked, and the repeat call keeps the same parent question and gets an answer given in between', async (context) => {
  const { child, holdRecorded, reAskAfterMs, ownToolFailure, stillPendingDenial } = kimiQuestionChild();
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const firstCall = holdRecorded();
    const requestId = child._conversationApproval?.requestId;
    assert.ok(requestId, 'the Kimi question is held for the parent');
    context.mock.timers.tick(reAskAfterMs);
    assert.deepEqual(await firstCall, stillPendingDenial, 'the open call is re-asked before the Kimi cap');
    assert.equal(child._conversationApproval?.requestId, requestId, 'the re-ask keeps the parent question open');

    let repeatReply: unknown = 'open';
    const repeatCall = holdRecorded().then((reply) => { repeatReply = reply; return reply; });
    assert.equal(child._conversationApproval?.requestId, requestId, 'the repeat call attaches to the same pending question');
    child._approvals.releaseAfterHookEvent('posttoolusefailure', ownToolFailure);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(repeatReply, 'open', 'the first denied call result arriving late does not release the repeat call');
    assert.equal(child._conversationApproval?.requestId, requestId);
    context.mock.timers.tick(reAskAfterMs);
    assert.deepEqual(await repeatCall, stillPendingDenial);
    child._approvals.releaseAfterHookEvent('posttoolusefailure', ownToolFailure);

    assert.equal(child.answerConversationApproval(requestId, { 'Do you prefer red or blue?': 'Blue' }), true);
    assert.equal(child._conversationApproval, null);
    const reorderedInput = { questions: (recordedKimiQuestion().tool_input as { questions: Record<string, unknown>[] }).questions.map((question) => Object.fromEntries(Object.entries(question).reverse())) };
    const answeredCall = child.holdConversationPermission({ ...recordedKimiQuestion(), tool_input: reorderedInput }, new AbortController().signal);
    assert.equal(child._conversationApproval, null, 'a repeat with its keys reordered is the same question, not a new one for the parent');
    assert.deepEqual(await answeredCall, answeredDenial('Answered in Glimmervoid: Do you prefer red or blue? = Blue. Take these as the answers and continue without asking again.'), 'an answer given while parked reaches the next call');
  } finally {
    child.destroy();
  }
});

test('a parked Kimi question the parent hands to the operator goes to Kimi\'s own terminal on the repeat call instead of back to the parent', async (context) => {
  const { child, holdRecorded, reAskAfterMs, stillPendingDenial } = kimiQuestionChild();
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const firstCall = holdRecorded();
    const requestId = child._conversationApproval?.requestId;
    assert.ok(requestId);
    context.mock.timers.tick(reAskAfterMs);
    assert.deepEqual(await firstCall, stillPendingDenial);
    assert.equal(child.releaseQuestionHold(requestId), true);
    const repeatCall = holdRecorded();
    assert.equal(child._conversationApproval, null, 'the parent is not asked again after handing the question to the operator');
    assert.equal(await repeatCall, null, 'the repeat call after a hand-off fails open to the terminal');
  } finally {
    child.destroy();
  }
});

function recordedKimiQuestion(): Record<string, unknown> {
  return recordedQuestionPayload('v2-kimi-ask-question.jsonl', 'pretooluse');
}

function kimiQuestionChild() {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-kimi-re-ask-'));
  const child = new Session({ id: 'kimi-child', name: 'kimi-child', path: projectPath, agent: 'kimi', holdsQuestionsForParent: true, ptySpawn: () => capturingPty([]) });
  const capSeconds = getAdapter('kimi')?.hooks?.questionHoldCapSeconds;
  assert.ok(capSeconds, 'the Kimi adapter declares its question hold cap');
  const holdRecorded = () => {
    const held = child.holdConversationPermission(recordedKimiQuestion(), new AbortController().signal);
    assert.ok(held, 'the recorded Kimi question is held');
    return held;
  };
  return {
    child,
    holdRecorded,
    reAskAfterMs: (capSeconds - 30) * 1000,
    ownToolFailure: { ...recordedKimiQuestion(), hook_event_name: 'PostToolUseFailure' },
    stillPendingDenial: answeredDenial('Your parent session has not answered yet. Call this tool again with exactly the same questions to keep waiting for its answer.'),
  };
}
