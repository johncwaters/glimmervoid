import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import { createAgentIngressApp, listenAgentIngressSocket } from '../server/backend/backend-http.ts';
import { createHeavyCommandGate } from '../server/spawn-gate.ts';
import { STATES } from '../shared/states.ts';
import type { OutcomeName } from '../shared/outcome-names.ts';
import { Session } from '../session/sessions.ts';
import type { AgentApiPort } from '../server/agent-api-wiring.ts';
import { main as relayHook } from '../session/hook-relay.ts';
import codexAdapter from '../session/adapters/codex.ts';
import { codexHookPlanFor } from '../session/core/codex-version-core.ts';
import { Readable } from 'node:stream';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { closeSocket, dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import type { UserPromptSubmitHookResponse } from '../shared/contracts/refocus.ts';
import type { AgentNote } from '../shared/contracts/hooks.ts';
import { CONVERSATION_PERMISSION_HOOK_EVENT, REQUEST_USER_INPUT_TOOL_NAME } from '../shared/contracts/session.ts';
import { DISPLAY_EXPLAIN_LINE } from '../mcp/core/instructions.ts';

const SESSION_ID = 'hook-route-session';

async function agentReplyOf(response: Response): Promise<Record<string, unknown>> {
  const replyText = await response.text();
  return replyText ? JSON.parse(replyText) : {};
}
const CODEX_SESSION_ID = 'hook-route-codex-session';
const ANTIGRAVITY_SESSION_ID = 'hook-route-antigravity-session';

interface HookRouteContext {
  tmpDir: string;
  prevEnv: string | undefined;
  server: Server;
  backend: Backend;
  base: string;
  session: Session;
  token: string;
}

const booted: { context: HookRouteContext | null } = { context: null };
const bootWarnings: Error[] = [];
const collectBootWarning = (warning: Error) => bootWarnings.push(warning);

function ctx(): HookRouteContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

test.before(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hookroute-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    projects: [{ id: SESSION_ID, name: 'hook route', path: projectDir }, { id: CODEX_SESSION_ID, name: 'hook route codex', path: projectDir, agent: 'codex' }, { id: ANTIGRAVITY_SESSION_ID, name: 'hook route antigravity', path: projectDir, agent: 'antigravity' }],
    teams: [],
    repoRoots: [],
    autoResume: false,
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = cfgPath;

  const server = http.createServer();
  process.on('warning', collectBootWarning);
  const backend = createBackend(server, { staticDir: null });
  await new Promise((resolve) => setImmediate(resolve));
  process.off('warning', collectBootWarning);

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

test('unknown session id is rejected 404 with ok:false', async () => {
  const res = await fetch(`${ctx().base}/hook/no-such-session/Stop`, {
    method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'unknown-session');
});

test('missing and bad tokens are rejected', async () => {
  const noToken = await fetch(`${ctx().base}/hook/any/Stop`, { method: 'POST', body: '{}' });
  assert.notEqual(noToken.status, 200, 'no token never yields 200');
  const badToken = await fetch(`${ctx().base}/hook/any/Stop?t=wrong-token`, { method: 'POST', body: '{}' });
  assert.notEqual(badToken.status, 200, 'bad token never yields 200');
});

test('a rejected hook call logs nothing carrying its token, session id or body', async () => {
  const { base } = ctx();
  const secretToken = 'glimmervoid-fake-bearer-DO-NOT-LOG-9f3c1a';
  const secretBody = JSON.stringify({ transcript_path: '/home/someone/never-logged.jsonl' });
  const captured: string[] = [];
  const realLog = console.log;
  const realWarn = console.warn;
  const realError = console.error;
  console.log = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  try {
    const rejected = await fetch(`${base}/hook/${SESSION_ID}/Stop?t=${encodeURIComponent(secretToken)}`, {
      method: 'POST', body: secretBody, headers: { 'content-type': 'application/json' },
    });
    assert.equal(rejected.status, 403);
  } finally {
    console.log = realLog;
    console.warn = realWarn;
    console.error = realError;
  }

  const everythingLogged = captured.join('\n');
  assert.equal(everythingLogged.includes(secretToken), false, 'the presented token is never logged');
  assert.equal(everythingLogged.includes(SESSION_ID), false, 'the session id is never logged');
  assert.equal(everythingLogged.includes('never-logged.jsonl'), false, 'the request body is never logged');
});

test('a hook call arriving off loopback is refused under its own outcome name', async () => {
  const recorded: OutcomeName[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    recordOutcome: (name) => { recorded.push(name); },
    logger: { warn: () => {} },
  });
  const server = http.createServer((request, response) => {
    Object.defineProperty(request.socket, 'remoteAddress', { value: '203.0.113.10' });
    app(request, response);
  });
  await listenOnLoopback(server);

  try {
    const response = await fetch(`http://127.0.0.1:${boundPort(server)}/hook/${SESSION_ID}/Stop`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 403);
    await response.text();
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }

  assert.deepEqual(recorded, ['hookRejectedNonLoopback']);
});

function postOverUnixSocket(socketPath: string, requestPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method: 'POST', headers: { host: '127.0.0.1' } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode ?? 0));
    });
    request.on('error', reject);
    request.end('{}');
  });
}

test('a session ingress socket serves hook calls as local and no dashboard route', async () => {
  const handledSessionIds: string[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: (envelope) => { handledSessionIds.push(String(envelope.glimmervoidId)); return { status: 200, reason: 'ok' }; } },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    logger: { warn: () => {} },
  });
  const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-ingress-'));
  const socketPath = path.join(socketDirectory, 'ingress.sock');
  const ingressSocket = await listenAgentIngressSocket({ socketPath, ingressApp: app });

  try {
    assert.equal(await postOverUnixSocket(socketPath, `/hook/${SESSION_ID}/Stop`), 200);
    assert.equal(await postOverUnixSocket(socketPath, '/control-token'), 404);
  } finally {
    await ingressSocket.close();
    fs.rmSync(socketDirectory, { recursive: true, force: true });
  }

  assert.deepEqual(handledSessionIds, [SESSION_ID]);
});

test('a successful hook callback with nothing for the agent answers an empty body', async () => {
  const { base, token } = ctx();
  const res = await fetch(`${base}/hook/${SESSION_ID}/NotARealHook?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    body: '{}',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
});

function capturedQuestionHookPayload(fixtureName: string): string {
  const questionRecord = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', fixtureName), 'utf8')
    .split('\n').filter((line) => line.includes('"pretooluse-question"')).map((line) => JSON.parse(line))[0];
  return JSON.stringify(questionRecord.payload);
}

function injectedHookToken(session: NonNullable<ReturnType<Backend['getSession']>>): string | null {
  session._hooks.inject();
  return session._hooks.token();
}

test('an agent run nested in a Codex turn never takes over the session, while /new after an interrupted turn does', async () => {
  const { base, backend } = ctx();
  const session = backend.getSession(CODEX_SESSION_ID);
  assert.ok(session);
  const token = encodeURIComponent(String(injectedHookToken(session)));
  const post = async (event: string, conversationId: string, payload: Record<string, unknown> = {}) => {
    const response = await fetch(`${base}/hook/${CODEX_SESSION_ID}/${event}?t=${token}`, { method: 'POST', body: JSON.stringify({ session_id: conversationId, ...payload }), headers: { 'content-type': 'application/json' } });
    assert.equal(response.status, 200);
  };
  const observedPrompts: unknown[] = [];
  session.on('hook-event', ({ event, payload }) => { if (event === 'userpromptsubmit') observedPrompts.push(payload.prompt); });
  const nestedRun = async (conversationId: string) => {
    await post('sessionstart', conversationId, { source: 'startup' });
    await post('userpromptsubmit', conversationId, { prompt: 'nested' });
    await post('stop', conversationId);
  };
  await post('sessionstart', 'conversation-outer', { source: 'startup' });
  await post('userpromptsubmit', 'conversation-outer', { prompt: 'outer' });
  await nestedRun('conversation-nested');
  assert.equal(session.resumeSessionId, 'conversation-outer');
  assert.deepEqual(observedPrompts, ['outer']);

  session.state = STATES.WAITING;
  assert.equal(session.transition('check_terminal_dismiss'), true);
  await post('stop', 'conversation-nested');
  for (const source of ['compact', 'resume']) await post('sessionstart', 'conversation-nested', { source });
  await post('userpromptsubmit', 'conversation-nested', { prompt: 'nested' });
  assert.equal(session.resumeSessionId, 'conversation-outer');

  await post('posttooluse', 'conversation-outer', { tool_name: 'Bash', tool_input: { command: 'git status' } });
  await nestedRun('conversation-nested-after-blocked-stop');
  await post('stop', 'conversation-outer');
  assert.equal(session.resumeSessionId, 'conversation-outer');

  await post('sessionstart', 'conversation-new', { source: 'startup' });
  await post('userpromptsubmit', 'conversation-new', { prompt: 'after new' });
  assert.equal(session.resumeSessionId, 'conversation-new');
  assert.deepEqual(observedPrompts, ['outer', 'after new']);

  await post('stop', 'conversation-new');
  await post('sessionstart', 'conversation-late-nested', { source: 'startup' });
  await post('userpromptsubmit', 'conversation-late-nested', { prompt: 'late nested' });
  await post('userpromptsubmit', 'conversation-new', { prompt: 'owner is back' });
  await post('stop', 'conversation-late-nested');
  await post('stop', 'conversation-new');
  await post('userpromptsubmit', 'conversation-late-nested', { prompt: 'late nested again' });
  assert.equal(session.resumeSessionId, 'conversation-new');
  assert.equal(observedPrompts.at(-1), 'owner is back');
});

test('a pretooluse-question hook an agent home still installs answers an empty body, so the question goes to the operator', async () => {
  const { base, backend, token: claudeToken } = ctx();
  const askedQuestionByAgent = [
    { sessionId: SESSION_ID, question: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue (Recommended)' }] }] } }) },
    { sessionId: CODEX_SESSION_ID, question: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: REQUEST_USER_INPUT_TOOL_NAME, tool_input: { questions: [{ id: 'color', header: 'Color', question: 'Red or blue?', options: [{ label: 'Red', description: 'Red' }, { label: 'Blue (Recommended)', description: 'Blue' }] }] } }) },
    { sessionId: ANTIGRAVITY_SESSION_ID, question: capturedQuestionHookPayload('v2-antigravity-ask-question.jsonl') },
  ];
  for (const { sessionId, question } of askedQuestionByAgent) {
    const session = backend.getSession(sessionId);
    assert.ok(session, sessionId);
    const token = encodeURIComponent(String(sessionId === SESSION_ID ? claudeToken : injectedHookToken(session)));
    const response = await fetch(`${base}/hook/${sessionId}/pretooluse-question?t=${token}`, { method: 'POST', body: question, headers: { 'content-type': 'application/json' } });
    assert.equal(response.status, 200, sessionId);
    assert.equal(await response.text(), '', sessionId);
    let relayedToAgent = '';
    await relayHook(['pretooluse-question'], Readable.from([Buffer.from(question, 'utf8')]), { GLIMMERVOID_HOOK_URL: `${base}/hook/${sessionId}?t=${token}` }, { write: (text: string) => { relayedToAgent += text; } });
    assert.equal(relayedToAgent, '', sessionId);
  }
});

test('malformed JSON body is tolerated (route answers, does not throw)', async () => {
  const res = await fetch(`${ctx().base}/hook/no-such-session/Stop`, { method: 'POST', body: '{not json' });
  assert.equal(res.status, 404, 'body parse failure falls back to {} and the route still answers');
});

test('a body over its event cap is aborted and the server survives', async () => {
  const { base } = ctx();
  const big = 'x'.repeat(600 * 1024);

  await fetch(`${base}/hook/no-such-session/Stop`, { method: 'POST', body: big })
    .then((res) => assert.notEqual(res.status, 200, 'oversize never yields 200'))
    .catch(() => {  });

  const after = await fetch(`${base}/hook/no-such-session/Stop`, { method: 'POST', body: '{}' });
  assert.equal(after.status, 404, 'server is still alive and routing after the aborted request');
});

test('a hook event or agent verb named after an Object prototype key gets the default body cap, not a refused connection', async () => {
  const { base } = ctx();
  for (const prototypeKey of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const smallBodyStatusOn = (route: string) => fetch(`${base}/${route}/no-such-session/${prototypeKey}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
      .then((reply) => reply.status, () => 'refused');
    assert.equal(await smallBodyStatusOn('hook'), 404, `a small ${prototypeKey} hook body reaches the router`);
    assert.notEqual(await smallBodyStatusOn('agent'), 'refused', `a small ${prototypeKey} agent body is answered, not dropped`);
    const oversizeReply = await fetch(`${base}/hook/no-such-session/${prototypeKey}`, { method: 'POST', body: 'x'.repeat(70 * 1024) }).then((reply) => reply.status, () => 'refused');
    assert.notEqual(oversizeReply, 404, `a ${prototypeKey} hook body over the default cap is refused`);
  }
});

test('a PermissionRequest, Stop, SubagentStop or PostCompact over 64 KB reaches the hook router, on the held permission route too', async () => {
  const routedEvents: string[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: (input) => { routedEvents.push(String(input.event)); return { status: 200, reason: 'test' }; } },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
  });
  const server = http.createServer(app);
  await listenOnLoopback(server);
  try {
    const largeBody = JSON.stringify({ tool_name: 'ExitPlanMode', tool_input: { plan: 'x'.repeat(100 * 1024) }, last_assistant_message: 'x'.repeat(100 * 1024) });
    const routes = ['permissionrequest', CONVERSATION_PERMISSION_HOOK_EVENT, 'stop', 'subagentstop', 'postcompact'];
    for (const route of routes) {
      const response = await fetch(`http://127.0.0.1:${boundPort(server)}/hook/${SESSION_ID}/${route}?t=accepted`, {
        method: 'POST', body: largeBody, headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, 200, route);
    }
    assert.deepEqual(routedEvents, routes);
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }
});

test('compact SessionStart uses the registered current task title', async () => {
  const { base, token, session } = ctx();
  const previousCustomTitle = session.customTitle;
  session.setCustomTitle('Fix command relay');
  try {
    for (const source of ['compact', 'startup', 'resume', 'clear']) {
      const response = await fetch(`${base}/hook/${SESSION_ID}/sessionstart?t=${encodeURIComponent(token)}`, {
        method: 'POST', body: JSON.stringify({ source }), headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, 200);
      const reply = await agentReplyOf(response);
      if (source !== 'compact') {
        assert.equal(reply.hookSpecificOutput, undefined);
        continue;
      }
      assert.deepEqual(reply.hookSpecificOutput, {
        hookEventName: 'SessionStart',
        additionalContext: 'Context was just compacted. Current task: "Fix command relay". Before your next step, check it still serves this intent and drop work that does not.',
      });
    }
  } finally {
    session.setCustomTitle(previousCustomTitle);
  }
});

test('compact SessionStart never injects a refined task title into the agent context', async () => {
  const { base, token, session } = ctx();
  const previousRefinedTitle = session._taskTitleSources.refinedTitle ?? null;
  session.applyTaskTitleRefinement({ action: 'replace', title: 'Injected refined title' });
  try {
    assert.equal(session.name, 'Injected refined title');
    const response = await fetch(`${base}/hook/${SESSION_ID}/sessionstart?t=${encodeURIComponent(token)}`, {
      method: 'POST', body: JSON.stringify({ source: 'compact' }), headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    const reply = await agentReplyOf(response);
    assert.doesNotMatch(JSON.stringify(reply), /Injected refined title/);
  } finally {
    session._taskTitleSources.refinedTitle = previousRefinedTitle;
    session._updateTaskTitle();
  }
});

test('refocus lookups run only for accepted compact SessionStart', async () => {
  const lookedUpSessionIds: string[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: (input) => ({ status: input.token === 'accepted' ? 200 : 403, reason: 'test' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    refocusContextFor: (sessionId) => {
      lookedUpSessionIds.push(sessionId);
      return { taskTitle: 'Fix relay' };
    },
  });
  const server = http.createServer(app);
  await listenOnLoopback(server);
  try {
    for (const { event, source, token, hasReminder } of [
      { event: 'SessionStart', source: 'compact', token: 'accepted', hasReminder: true },
      { event: 'sessionstart', source: 'startup', token: 'accepted', hasReminder: false },
      { event: 'sessionstart', source: 'compact', token: 'rejected', hasReminder: false },
      { event: 'statusline', source: 'compact', token: 'accepted', hasReminder: false },
    ]) {
      const response = await fetch(`http://127.0.0.1:${boundPort(server)}/hook/${SESSION_ID}/${event}?t=${token}`, {
        method: 'POST', body: JSON.stringify({ source }), headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, token === 'accepted' ? 200 : 403);
      const reply = await agentReplyOf(response);
      if (!hasReminder) {
        assert.equal(reply.hookSpecificOutput, undefined);
        continue;
      }
      assert.deepEqual(reply.hookSpecificOutput, {
        hookEventName: 'SessionStart',
        additionalContext: 'Context was just compacted. Current task: "Fix relay". Before your next step, check it still serves this intent and drop work that does not.',
      });
    }
    assert.deepEqual(lookedUpSessionIds, [SESSION_ID]);
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }
});

test('an accepted UserPromptSubmit prints the pending prompt context in the shape its agent reads, and only once', async () => {
  const pendingReplies: UserPromptSubmitHookResponse[] = [
    { message: 'You run under Glimmervoid.' },
    { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Board "Plan" changed since your last read:' } },
  ];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: (input) => ({ status: input.token === 'accepted' ? 200 : 403, reason: 'test' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    takePromptSupervision: () => pendingReplies.shift() ?? null,
  });
  const server = http.createServer(app);
  await listenOnLoopback(server);
  async function relayedOutput(event: string, token: string): Promise<string> {
    let printed = '';
    await relayHook([event], Readable.from([Buffer.from('{}', 'utf8')]), {
      GLIMMERVOID_HOOK_URL: `http://127.0.0.1:${boundPort(server)}/hook/${SESSION_ID}?t=${token}`,
    }, { write: (text: string) => { printed += text; } });
    return printed;
  }
  try {
    assert.equal(await relayedOutput('UserPromptSubmit', 'rejected'), '');
    assert.equal(await relayedOutput('Stop', 'accepted'), '');
    assert.deepEqual(JSON.parse(await relayedOutput('UserPromptSubmit', 'accepted')), { message: 'You run under Glimmervoid.' });
    assert.deepEqual(JSON.parse(await relayedOutput('UserPromptSubmit', 'accepted')), {
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Board "Plan" changed since your last read:' },
    });
    assert.equal(await relayedOutput('UserPromptSubmit', 'accepted'), '');
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }
});

test('a tool hook names a Glimmervoid command once per conversation to the main agent, never one the session already ran, and reports it shown and followed', async () => {
  const { base, token } = ctx();
  const commandNotes: string[] = [];
  ctx().session.on('command-note', ({ command, outcome }: { command: string; outcome: string }) => commandNotes.push(`${command} ${outcome}`));
  async function postToolHook(event: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`${base}/hook/${SESSION_ID}/${event}?t=${encodeURIComponent(token)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    return await agentReplyOf(response) as Record<string, unknown>;
  }
  const recordedHooks = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'v2-claude-code-command-hint.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event?: string; payload?: Record<string, unknown> });
  const screenshotCall = recordedHooks.find((record) => record.event === 'posttooluse')?.payload;
  assert.ok(screenshotCall, 'the live capture holds the PostToolUse of the image-writing shell call');
  assert.equal((await postToolHook('PostToolUse', { ...screenshotCall, agent_id: 'a07da649a7e1aee27' })).hookSpecificOutput, undefined);
  const firstReply = await postToolHook('PostToolUse', screenshotCall);
  assert.deepEqual(firstReply.hookSpecificOutput, {
    hookEventName: 'PostToolUse',
    additionalContext: 'Glimmervoid: a screenshot or a picture of something you made (slides, a clip) goes in the Display pane as a display image element, and an HTML page, mockup or component to try as a display page element; never publish a Claude artifact, Claude doc or other hosted page, or ask the operator to open the file, unless the operator names that place.',
  });
  assert.equal((await postToolHook('PostToolUse', screenshotCall)).hookSpecificOutput, undefined);
  ctx().session.noteCommandRan('display');
  ctx().session.noteCommandRan('display');
  assert.deepEqual(commandNotes, ['display shown', 'display ran', 'display followed']);
  ctx().session.noteCommandRan('push');
  ctx().session.noteCommandRan('push');
  assert.deepEqual(commandNotes, ['display shown', 'display ran', 'display followed', 'push ran']);
  const failedPush = { tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' }, error: 'Exit code 1' };
  assert.equal((await postToolHook('PostToolUseFailure', failedPush)).hookSpecificOutput, undefined);
  const handMadeWorktree = { tool_name: 'Bash', tool_input: { command: 'git -c core.autocrlf=false -C "/Users/me/my projects/dotfiles" worktree add ../.glimmervoid-worktrees/dotfiles-fix -b fix/thing' } };
  assert.equal((await postToolHook('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git status' } })).hookSpecificOutput, undefined);
  assert.deepEqual((await postToolHook('PostToolUse', handMadeWorktree)).hookSpecificOutput, {
    hookEventName: 'PostToolUse',
    additionalContext: 'Glimmervoid owns checkouts for this session. Run glimmervoid checkout <repo> instead, so the checkout is cleaned up when the session closes.',
  });
  const codexEchoCall = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'v2-codex-command-hint.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event?: string; payload?: Record<string, unknown> })
    .find((record) => record.event === 'posttooluse')?.payload;
  await postToolHook('SessionStart', { source: 'clear', session_id: codexEchoCall?.session_id });
  let relayedToCodex = '';
  await relayHook(['PostToolUse'], Readable.from([Buffer.from(JSON.stringify(codexEchoCall), 'utf8')]), {
    GLIMMERVOID_HOOK_URL: `${base}/hook/${SESSION_ID}?t=${encodeURIComponent(token)}`,
  }, { write: (text: string) => { relayedToCodex += text; } });
  assert.deepEqual(JSON.parse(relayedToCodex), { hookSpecificOutput: firstReply.hookSpecificOutput }, 'a cleared conversation gets the hint again, and the command relay hands it to Codex');
  await postToolHook('SessionStart', { source: 'clear', session_id: codexEchoCall?.session_id });
  ctx().session.noteCommandRan('display');
  assert.equal((await postToolHook('PostToolUse', screenshotCall)).hookSpecificOutput, undefined, 'running display suppresses the file display hint');
});

async function postedHookReply(sessionId: string, event: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const session = ctx().backend.getSession(sessionId);
  assert.ok(session, sessionId);
  const response = await fetch(`${ctx().base}/hook/${sessionId}/${event}?t=${encodeURIComponent(String(session._hooks.token()))}`, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(response.status, 200);
  return await agentReplyOf(response) as Record<string, unknown>;
}

test('an Antigravity agent that starts a subagent gets the spawn hint with its next prompt, since Antigravity takes no tool hook context, and only a run after that prompt counts as following it', async () => {
  const antigravitySession = ctx().backend.getSession(ANTIGRAVITY_SESSION_ID);
  assert.ok(antigravitySession);
  antigravitySession._hooks.inject();
  const injectedMessageOf = (reply: Record<string, unknown>) => (reply as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] }).injectSteps?.[0]?.systemMessage?.systemMessage;
  const commandNotes: string[] = [];
  antigravitySession.on('command-note', ({ command, outcome }: { command: string; outcome: string }) => commandNotes.push(`${command} ${outcome}`));
  assert.deepEqual(await postedHookReply(ANTIGRAVITY_SESSION_ID, 'PostToolUse', { tool_name: 'Agent', tool_input: { prompt: 'look around' } }), {});
  antigravitySession.noteCommandRan('spawn');
  assert.deepEqual(commandNotes, ['spawn ran']);
  assert.match(String(injectedMessageOf(await postedHookReply(ANTIGRAVITY_SESSION_ID, 'UserPromptSubmit', { prompt: 'next' }))), /glimmervoid spawn <prompt> is also available/);
  assert.equal(injectedMessageOf(await postedHookReply(ANTIGRAVITY_SESSION_ID, 'UserPromptSubmit', { prompt: 'again' })), DISPLAY_EXPLAIN_LINE);
  assert.deepEqual(commandNotes, ['spawn ran', 'spawn shown']);
});

test('a prompt asking for a drawing gets the display hint once even when naming a board, and board prompts get no board or show hints', async () => {
  const codexSession = ctx().backend.getSession(CODEX_SESSION_ID);
  assert.ok(codexSession);
  codexSession._hooks.inject();
  const contextOf = async (prompt: unknown) => (await postedHookReply(CODEX_SESSION_ID, 'UserPromptSubmit', { prompt }) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
  const commandNotes: string[] = [];
  codexSession.on('command-note', ({ command, outcome }: { command: string; outcome: string }) => commandNotes.push(`${command} ${outcome}`));
  const talkPrompt = [{ type: 'text', text: "use the board to create a brief 'talk' or explanation of the architecture for my team" }];
  assert.equal(await contextOf(talkPrompt), DISPLAY_EXPLAIN_LINE, 'a board talk prompt gets no whiteboard or show hint');
  assert.equal(await contextOf([{ type: 'text', text: 'open the whiteboard and plan this' }]), DISPLAY_EXPLAIN_LINE, 'a whiteboard prompt gets no board hint');
  const boardNotification = '<task-notification>\n<status>completed</status>\n<result>draw it on the whiteboard</result>\n</task-notification>';
  assert.equal(await contextOf([{ type: 'text', text: boardNotification }]), DISPLAY_EXPLAIN_LINE, 'a background task notification is not an operator request');
  const diagramPrompt = [{ type: 'text', text: 'create a graph on the board showing how state can transition' }];
  const diagramReply = String(await contextOf(diagramPrompt));
  assert.match(diagramReply, /in the Display pane with display, as a flow/);
  assert.doesNotMatch(diagramReply, /whiteboard/);
  assert.equal(await contextOf(diagramPrompt), DISPLAY_EXPLAIN_LINE);
  const fileAfterDrawing = await postedHookReply(CODEX_SESSION_ID, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/tmp/diagram.html' } });
  assert.match(String((fileAfterDrawing.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? ''), /Display pane as a display image element/, 'display drawing hint does not suppress display file hint before display runs');
  assert.deepEqual(commandNotes, ['display shown']);
  await postedHookReply(CODEX_SESSION_ID, 'SessionStart', { source: 'clear' });
  const fileFirst = await postedHookReply(CODEX_SESSION_ID, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/tmp/shot.png' } });
  assert.match(String((fileFirst.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? ''), /Display pane as a display image element/);
  const drawingAfterFile = String(await contextOf([{ type: 'text', text: 'draw a flowchart of the auth pipeline' }]));
  assert.match(drawingAfterFile, /in the Display pane with display, as a flow/, 'display file hint does not suppress display drawing hint before display runs');
  codexSession.noteCommandRan('display');
  assert.deepEqual(commandNotes, ['display shown', 'display shown', 'display ran', 'display followed']);
  const antigravitySession = ctx().backend.getSession(ANTIGRAVITY_SESSION_ID);
  assert.ok(antigravitySession);
  await postedHookReply(ANTIGRAVITY_SESSION_ID, 'SessionStart', { conversationId: 'agy-hint-conv', source: 'clear' });
  await postedHookReply(ANTIGRAVITY_SESSION_ID, 'PostToolUse', { conversationId: 'agy-hint-conv', toolCall: { name: 'write_file', args: { Path: '/tmp/card.html' } } });
  const agyReply = await postedHookReply(ANTIGRAVITY_SESSION_ID, 'PreInvocation', { conversationId: 'agy-hint-conv', invocationNum: 0, lastUserInput: 'draw a diagram of the pipeline' }) as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] };
  const agyContext = agyReply.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
  assert.match(agyContext, /Display pane as a display image element/);
  assert.match(agyContext, /in the Display pane with display, as a flow/);
  const agyWakeReply = await postedHookReply(ANTIGRAVITY_SESSION_ID, 'PreInvocation', { conversationId: 'agy-hint-conv', invocationNum: 0, lastUserInput: 'draw a diagram of the pipeline' });
  assert.deepEqual(agyWakeReply, {}, 'a background wakeup with unchanged lastUserInput does not re-emit the Display reminder');
});

test('hooks-report agentNotes omits board and show hints and attached-board notice while keeping Display hints and Board changes', async () => {
  const client = await dashboardClient(boundPort(ctx().server));
  const socket = await openRecordingSocket<{ type?: string; requestId?: string; agentNotes?: AgentNote[] }>(client);
  try {
    socket.ws.send(JSON.stringify({ type: 'request-hooks-report', requestId: 'hooks-notes-check' }));
    const report = await waitForMessage(socket, (frame) => frame.type === 'hooks-report' && frame.requestId === 'hooks-notes-check', 'the hooks report');
    const notes = report.agentNotes ?? [];
    const names = notes.map((note) => note.name);
    assert.ok(names.includes('display file hint'));
    assert.ok(names.includes('display drawing hint'));
    assert.ok(names.includes('Board changes'));
    assert.equal(names.includes('whiteboard hint'), false);
    assert.equal(names.includes('show hint'), false);
    assert.equal(names.includes('Board beside the session'), false);
    for (const note of notes.filter((entry) => entry.name !== 'Board changes')) {
      assert.doesNotMatch(note.text, /\bwhiteboard\b|glimmervoid show/i, `${note.name} mentions no board hint`);
    }
  } finally {
    await closeSocket(socket.ws);
  }
});

test('a Claude conversation gets the Glimmervoid start line with its first prompt after /clear, once, whatever its launch arguments', async () => {
  const { base, token } = ctx();
  async function postHook(event: string, payload: Record<string, unknown>): Promise<{ hookSpecificOutput?: { additionalContext?: string } }> {
    const response = await fetch(`${base}/hook/${SESSION_ID}/${event}?t=${encodeURIComponent(token)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    return await agentReplyOf(response) as { hookSpecificOutput?: { additionalContext?: string } };
  }
  await postHook('SessionStart', { source: 'clear' });
  const firstPromptReply = await postHook('UserPromptSubmit', { prompt: 'first' });
  assert.match(String(firstPromptReply.hookSpecificOutput?.additionalContext), /^Glimmervoid supervises this session\./);
  assert.equal((await postHook('UserPromptSubmit', { prompt: 'second' })).hookSpecificOutput?.additionalContext, DISPLAY_EXPLAIN_LINE);
});


test('PreToolUse queues heavy shell commands on heavyCommandGate and releases on PostToolUse or PostToolUseFailure', async () => {
  const gate = createHeavyCommandGate({ maxSlots: 1, defaultLeaseTtlMs: 30_000 });
  const ingressApp = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    heavyCommandGate: gate,
    heavyPreToolHoldMs: 500,
    logger: { warn: () => {} },
  });
  const ingressServer = http.createServer(ingressApp);
  await listenOnLoopback(ingressServer);
  const ingressBase = `http://127.0.0.1:${boundPort(ingressServer)}`;
  const post = (sessionId: string, event: string, payload: Record<string, unknown>) => fetch(`${ingressBase}/hook/${sessionId}/${event}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  try {
    const first = await post('sess-a', 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-1', tool_input: { command: 'npm test' } });
    assert.equal(first.status, 200);
    assert.equal(gate.snapshot().active.length, 1);

    const light = await post('sess-b', 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-light', tool_input: { command: 'git status' } });
    assert.equal(light.status, 200);

    let secondResolved = false;
    const secondPromise = post('sess-b', 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-2', tool_input: { command: 'npx tsc --noEmit' } })
      .then((response) => { secondResolved = true; return response; });
    for (let attempt = 0; attempt < 100 && gate.snapshot().queuedCount === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(secondResolved, false);
    assert.equal(gate.snapshot().queuedCount, 1);

    const unrelatedRead = await post('sess-a', 'PostToolUse', { tool_name: 'Read', tool_call_id: 'kimi-read-1' });
    assert.equal(unrelatedRead.status, 200);
    assert.equal(gate.snapshot().active.length, 1);
    assert.equal(gate.snapshot().queuedCount, 1);

    const releaseA = await post('sess-a', 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'tu-1' });
    assert.equal(releaseA.status, 200);
    const second = await secondPromise;
    assert.equal(second.status, 200);
    assert.equal(gate.snapshot().active.length, 1);
    assert.equal(gate.snapshot().active[0]?.sessionId, 'sess-b');

    const releaseB = await post('sess-b', 'PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'tu-2' });
    assert.equal(releaseB.status, 200);
    assert.equal(gate.snapshot().active.length, 0);
  } finally {
    gate.stop();
    ingressServer.closeAllConnections();
    await closeServer(ingressServer);
  }
});

test('hook route formats in-turn channel notices per adapter, skips subagents and turn-start PreInvocation, and does not consume on an abandoned request', async () => {
  const pendingNoticeById = new Map<string, string>();
  const claudeChild = new Session({ id: 'claude-child', name: 'claude-child', path: process.cwd(), agent: 'claude-code' });
  const agyChild = new Session({ id: 'agy-child', name: 'agy-child', path: process.cwd(), agent: 'antigravity' });
  const sessionsById = new Map<string, Session>([[claudeChild.id, claudeChild], [agyChild.id, agyChild]]);
  let enrichStarted!: () => void;
  const enrichStartedPromise = new Promise<void>((resolve) => { enrichStarted = resolve; });
  let releaseEnrich!: () => void;
  const releaseEnrichPromise = new Promise<void>((resolve) => { releaseEnrich = resolve; });
  let abandonedHandled!: () => void;
  const abandonedHandledPromise = new Promise<void>((resolve) => { abandonedHandled = resolve; });
  const stubAgentApi: AgentApiPort = {
    handle: async () => ({ status: 200, body: { ok: true } }),
    refuseRole: () => null,
    markChildWorktreeDiscard: () => {},
    watchSessionWakes: () => {},
    tellParent: () => false,
    takeInTurnNotice: (id: string) => {
      const line = pendingNoticeById.get(id) ?? null;
      pendingNoticeById.delete(id);
      return line;
    },
    sessionWakes: {
      pendingWakesBySession: () => [],
      cancelForOperator: async () => null,
      scheduleAtLimitReset: async () => null,
      alarms: () => [],
      onAlarm: () => () => {},
      onAlarmsMayHaveChanged: () => () => {},
      noteBudgetHoldReleased: () => {},
    },
    operatorRules: () => [],
    memoryEntriesOf: async () => [],
  };
  let responseClosed!: () => void;
  const responseClosedPromise = new Promise<void>((resolve) => { responseClosed = resolve; });
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: {
      enrich: async ({ payload }) => {
        if (payload.holdEnrich === true) {
          enrichStarted();
          await releaseEnrichPromise;
        }
        return payload;
      },
      handle: (envelope) => {
        if (typeof envelope.payload === 'object' && envelope.payload !== null && 'holdEnrich' in envelope.payload && envelope.payload.holdEnrich === true) abandonedHandled();
        return { status: 200, reason: 'ok' };
      },
    },
    getSession: (id) => sessionsById.get(id) ?? null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    getAgentApi: () => stubAgentApi,
  });
  const server = http.createServer((request, response) => {
    response.on('close', () => {
      if (!response.writableFinished) responseClosed();
    });
    app(request, response);
  });
  await listenOnLoopback(server);
  const baseUrl = `http://127.0.0.1:${boundPort(server)}`;
  const noticeLine = 'Glimmervoid: check unread mail.';
  try {
    pendingNoticeById.set('claude-child', noticeLine);
    const abortController = new AbortController();
    const abortedPost = fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ holdEnrich: true, tool_name: 'Bash' }), signal: abortController.signal,
    }).catch(() => null);
    await enrichStartedPromise;
    abortController.abort();
    await Promise.all([abortedPost, responseClosedPromise]);
    releaseEnrich();
    await abandonedHandledPromise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pendingNoticeById.get('claude-child'), noticeLine, 'an abandoned hook request never consumes the unread notice');

    await fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-glimmervoid-unheard': '1' }, body: JSON.stringify({ tool_name: 'Bash' }),
    });
    assert.equal(pendingNoticeById.get('claude-child'), noticeLine, 'a report the terminal keeper passes on for a caller that left never consumes the unread notice');

    const subagentReply = await agentReplyOf(await fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent_id: 'sub-1', tool_name: 'Bash' }),
    }));
    assert.equal(subagentReply.hookSpecificOutput, undefined, 'subagent PostToolUse never consumes parent notice');
    const firstReply = await agentReplyOf(await fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool_name: 'Bash' }),
    }));
    assert.deepEqual(firstReply.hookSpecificOutput, { hookEventName: 'PostToolUse', additionalContext: noticeLine });

    pendingNoticeById.set('agy-child', noticeLine);
    let relayedMidTurn = '';
    await relayHook(['PreInvocation'], Readable.from([Buffer.from(JSON.stringify({ invocationNum: 0 }), 'utf8')]), {
      GLIMMERVOID_HOOK_URL: `${baseUrl}/hook/agy-child?t=ok`,
    }, { write: (text: string) => { relayedMidTurn += text; } });
    assert.deepEqual(JSON.parse(relayedMidTurn), { injectSteps: [{ systemMessage: { systemMessage: noticeLine } }] });

    pendingNoticeById.set('claude-child', noticeLine);
    const oversizeSubagent = JSON.stringify({ tool_name: 'Read', tool_response: 'x'.repeat(200 * 1024), agent_id: 'sub-late' });
    const oversizeSubagentRes = await fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: oversizeSubagent,
    });
    assert.equal(oversizeSubagentRes.status, 200);
    assert.equal((await agentReplyOf(oversizeSubagentRes)).hookSpecificOutput, undefined, 'oversize subagent PostToolUse with late agent_id never consumes parent notice');

    let relayedAsync = '';
    await relayHook(['PostToolUse', 'async'], Readable.from([Buffer.from(JSON.stringify({ tool_name: 'Bash' }), 'utf8')]), {
      GLIMMERVOID_HOOK_URL: `${baseUrl}/hook/claude-child?t=ok`,
    }, { write: (text: string) => { relayedAsync += text; } });
    assert.equal(relayedAsync, '', 'async PostToolUse relay never consumes an unread notice');
    assert.equal(pendingNoticeById.get('claude-child'), noticeLine);

    const oversizeNestedAgentId = JSON.stringify({ tool_name: 'Read', tool_response: { agent_id: 'nested-not-subagent', data: 'x'.repeat(200 * 1024) } });
    const oversizeMainRes = await fetch(`${baseUrl}/hook/claude-child/PostToolUse`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: oversizeNestedAgentId,
    });
    assert.equal(oversizeMainRes.status, 200);
    assert.deepEqual((await agentReplyOf(oversizeMainRes)).hookSpecificOutput, { hookEventName: 'PostToolUse', additionalContext: noticeLine });

    pendingNoticeById.set('claude-child', noticeLine);
    let relayedOversize = '';
    await relayHook(['PostToolUse'], Readable.from([Buffer.from(oversizeNestedAgentId, 'utf8')]), {
      GLIMMERVOID_HOOK_URL: `${baseUrl}/hook/claude-child?t=ok`,
    }, { write: (text: string) => { relayedOversize += text; } });
    assert.deepEqual(JSON.parse(relayedOversize), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: noticeLine } });

    const missingFlagResult = await relayHook(['PostToolUse', 'unread'], Readable.from([]), {
      GLIMMERVOID_HOOK_URL: `${baseUrl}/hook/claude-child?t=ok`,
      GV_UNREAD_FLAG: path.join(os.tmpdir(), 'gv-missing-unread-flag-never-exists'),
    }, { write: () => {} });
    assert.equal(missingFlagResult.reason, 'no-unread');

    const codexArgs = codexAdapter.buildHookArgs({
      ...codexHookPlanFor('0.165.0'),
      relayLaunch: ['node', 'C:\\Program Files\\glimmervoid\\hook-relay.mjs'],
    });
    const postToolArg = codexArgs?.find((arg) => arg.startsWith('hooks.PostToolUse='));
    assert.ok(postToolArg, 'codex extended plan emits hooks.PostToolUse');
    assert.match(postToolArg, /command='"C:\/Program Files\/glimmervoid\/hook-relay\.mjs" PostToolUse unread'|command='node "C:\/Program Files\/glimmervoid\/hook-relay\.mjs" PostToolUse unread'/);
    assert.doesNotMatch(postToolArg, /\[\s*-f|if defined|if exist|\|\|/);
  } finally {
    claudeChild.destroy();
    agyChild.destroy();
    server.closeAllConnections();
    await closeServer(server);
  }
});

test('arbitrary PostToolUse (including oversize bodies) moves no derived status, fires no operator notification, and leaves a held awaiting-input state intact', async () => {
  const { base, session, token } = ctx();
  session.transition('user_start');
  session.transition('spawn_success', { spawnCwdExists: true });
  session.transition('first_output');
  session.transition('new_output');
  assert.equal(session.state, 'RUNNING');
  const stateChanges: string[] = [];
  const notifications: unknown[] = [];
  const onStateChange = (change: { from: string; to: string }) => { stateChanges.push(`${change.from}->${change.to}`); };
  const onNotify = (detail: unknown) => { notifications.push(detail); };
  session.on('state-change', onStateChange);
  session.on('notify', onNotify);
  const oversizeReadBody = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' }, tool_response: 'x'.repeat(120 * 1024) });
  try {
    for (const body of [JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' } }), oversizeReadBody]) {
      const readPostTool = await fetch(`${base}/hook/${SESSION_ID}/PostToolUse?t=${encodeURIComponent(token)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      assert.equal(readPostTool.status, 200);
      await readPostTool.text();
    }
    assert.equal(session.state, 'RUNNING');
    assert.deepEqual(stateChanges, []);
    assert.deepEqual(notifications, []);

    const askPermission = await fetch(`${base}/hook/${SESSION_ID}/PermissionRequest?t=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }),
    });
    assert.equal(askPermission.status, 200);
    await askPermission.text();
    assert.equal(session.state, 'WAITING');
    stateChanges.length = 0;
    notifications.length = 0;

    for (const body of [JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' } }), oversizeReadBody]) {
      const readWhileWaiting = await fetch(`${base}/hook/${SESSION_ID}/PostToolUse?t=${encodeURIComponent(token)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      assert.equal(readWhileWaiting.status, 200);
      await readWhileWaiting.text();
    }
    assert.equal(session.state, 'WAITING', 'arbitrary PostToolUse never clears an awaiting-input state');
    assert.deepEqual(stateChanges, []);
    assert.deepEqual(notifications, []);
  } finally {
    session.off('state-change', onStateChange);
    session.off('notify', onNotify);
  }
});

test('a backend boot adds no listener past the control socket server limit', () => {
  assert.deepEqual(bootWarnings.filter((warning) => warning.name === 'MaxListenersExceededWarning').map((warning) => warning.message), []);
});

test('a backend shutdown stops the watcher link, so its supervisor cannot respawn the watcher mid-shutdown', async () => {
  const settled = ctx().backend.shutdown();
  await Promise.allSettled([...settled.reaps, ...settled.stoppers.map((entry) => entry.promise)]);
  assert.ok(settled.stoppers.some((entry) => entry.name === 'watcher-link'));
});
