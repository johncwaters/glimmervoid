import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';

import { NotificationManager } from '../notifications/notification-manager.ts';
import { createBackendWebSockets } from '../server/backend/backend-websockets.ts';
import { createSessionEventWiring } from '../server/session/session-event-wiring.ts';
import claudeCode from '../session/adapters/claude-code.ts';
import { createCustomAdapter } from '../session/adapters/custom.ts';
import { Session } from '../session/sessions.ts';
import { ASK_USER_QUESTION_TOOL_NAME } from '../shared/contracts/session.ts';
import { SIGN_IN_PROMPT_KIND, STATES } from '../shared/states.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

const SESSION_ID = 'a0000000-0000-4000-8000-0000000000f1';
const ARROW_DOWN = '\x1b[B';
const SGR_WHEEL_DOWN = '\x1b[<65;40;12M';
const FOCUS_IN = '\x1b[I';
const CURSOR_POSITION_REPLY = '\x1b[12;1R';
const ESCAPE = '\x1b';
const WORKING_TITLE = `\x1b]0;${String.fromCodePoint(0x2802)} Claude Code\x07`;
const IDLE_TITLE = `\x1b]0;${String.fromCodePoint(0x2733)} Claude Code\x07`;

interface WaitingInputHarness {
  session: Session;
  ptyWrites: string[];
  acknowledgedIds: string[];
  operatorActivity: { count: number };
  sendInput: (data: string) => Promise<void>;
  close: () => Promise<void>;
}

function waitUntil(isDone: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (isDone()) { resolve(); return; }
      if (Date.now() - startedAt > timeoutMs) { reject(new Error('timed out waiting for the session')); return; }
      setTimeout(poll, 5);
    };
    poll();
  });
}

async function bootHarness(session: Session, notifications?: NotificationManager): Promise<WaitingInputHarness> {
  const ptyWrites: string[] = [];
  session.ptyProcess = capturingPty(ptyWrites);
  session._ptyAlive = true;
  const acknowledgedIds: string[] = [];
  const operatorActivity = { count: 0 };
  const wireSessionEvents = createSessionEventWiring({
    configStore: { save: () => null },
    config: { projects: [] },
    recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: () => {},
    phoneAlerts: { recheck: () => {} },
    notificationManager: notifications ?? {
      acknowledge: (id) => { acknowledgedIds.push(id); },
      trigger: () => {},
      noteOperatorActivity: () => { operatorActivity.count += 1; },
    },
    attachSessionPrLink: () => {},
    closeSessionDataClients: () => {},
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  });
  wireSessionEvents(session);

  const webSockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor: () => [],
    tokenMatches: () => true,
    getSession: (id) => (id === SESSION_ID ? session : null),
    logger: { warn: () => {} },
  });
  webSockets.attachDataConnection();
  const server = http.createServer();
  server.on('upgrade', (request, socket, head) => {
    webSockets.dataWss.handleUpgrade(request, socket, head, (webSocket) => {
      webSockets.dataWss.emit('connection', webSocket, request);
    });
  });
  await listenOnLoopback(server);
  const client = new WebSocket(`ws://127.0.0.1:${boundPort(server)}/terminals/${SESSION_ID}`);
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });

  const sendInput = async (data: string): Promise<void> => {
    const writesBefore = ptyWrites.length;
    client.send(JSON.stringify({ type: 'input', data }));
    await waitUntil(() => ptyWrites.length > writesBefore);
  };
  const close = async (): Promise<void> => {
    client.close();
    session.ptyProcess = null;
    session._ptyAlive = false;
    session.destroy();
    webSockets.dataWss.close();
    server.closeAllConnections();
    await closeServer(server);
  };
  return { session, ptyWrites, acknowledgedIds, operatorActivity, sendInput, close };
}

function claudeCodeAtPermissionPrompt(promptToolName: string | undefined = undefined, titleBeforePrompt: string | null = null): Session {
  const session = new Session({ id: SESSION_ID, name: 'question lane', path: process.cwd(), titleStabilizationMs: 40 });
  session.state = STATES.RUNNING;
  if (titleBeforePrompt !== null) session._titleSource.feed(titleBeforePrompt);
  session.ingestHookSignal({ signal: 'awaiting-input', source: 'hook', event: 'PermissionRequest', promptKind: 'permission', promptToolName, ts: Date.now() });
  assert.equal(session.state, STATES.WAITING);
  return session;
}

function claudeCodeAtAskUserQuestion(): Session {
  return claudeCodeAtPermissionPrompt(ASK_USER_QUESTION_TOOL_NAME);
}

test('a Claude Code card stays WAITING while the operator moves through the question, and the notification is acknowledged', async () => {
  const harness = await bootHarness(claudeCodeAtPermissionPrompt());
  try {
    await harness.sendInput(ARROW_DOWN);
    assert.equal(harness.session.state, STATES.WAITING);
    assert.equal(harness.session._pendingPromptKind, 'permission');
    assert.deepEqual(harness.acknowledgedIds, [SESSION_ID]);
    assert.equal(harness.operatorActivity.count, 1, 'a keystroke tells the phone rung the operator is at the dashboard');
  } finally {
    await harness.close();
  }
});

test('a touch scroll, focus report or terminal query reply on a Claude Code question neither ends WAITING nor acknowledges', async () => {
  const harness = await bootHarness(claudeCodeAtPermissionPrompt());
  try {
    await harness.sendInput(SGR_WHEEL_DOWN);
    await harness.sendInput(FOCUS_IN);
    await harness.sendInput(CURSOR_POSITION_REPLY);
    assert.equal(harness.session.state, STATES.WAITING);
    assert.deepEqual(harness.acknowledgedIds, []);
    assert.deepEqual(harness.ptyWrites, [SGR_WHEEL_DOWN, FOCUS_IN, CURSOR_POSITION_REPLY]);
    assert.equal(harness.operatorActivity.count, 0, 'terminal-generated bytes are not the operator at the keyboard');
  } finally {
    await harness.close();
  }
});

test('the title spinner after the question is answered moves the Claude Code card back to RUNNING', async () => {
  const harness = await bootHarness(claudeCodeAtAskUserQuestion());
  try {
    await harness.sendInput(ARROW_DOWN);
    await harness.sendInput('\r');
    assert.equal(harness.session.state, STATES.WAITING);
    harness.session._titleSource.feed(`\x1b]0;${String.fromCodePoint(0x2802)} Claude Code\x07`);
    assert.equal(harness.session.state, STATES.RUNNING);
  } finally {
    await harness.close();
  }
});

test('Escape at a Claude Code permission prompt leaves WAITING, and the idle title then completes the card', async () => {
  const harness = await bootHarness(claudeCodeAtPermissionPrompt(undefined, WORKING_TITLE));
  try {
    await harness.sendInput(ESCAPE);
    assert.equal(harness.session.state, STATES.RUNNING);
    harness.session._titleSource.feed(IDLE_TITLE);
    await waitUntil(() => harness.session.state === STATES.COMPLETE, 5000);
    assert.equal(harness.session.state, STATES.COMPLETE);
  } finally {
    await harness.close();
  }
});

test('looking at a Claude Code question whose title already went idle keeps it WAITING, and Escape then completes the card', async () => {
  const harness = await bootHarness(claudeCodeAtPermissionPrompt(ASK_USER_QUESTION_TOOL_NAME, WORKING_TITLE));
  try {
    harness.session._titleSource.feed(IDLE_TITLE);
    await waitUntil(() => harness.session._lastSignal?.signal === 'ready');
    assert.equal(harness.session.state, STATES.WAITING);
    harness.session.dismiss();
    assert.equal(harness.session.state, STATES.WAITING);
    assert.deepEqual(harness.acknowledgedIds, [SESSION_ID]);
    await harness.sendInput(ESCAPE);
    await waitUntil(() => harness.session.state === STATES.COMPLETE);
    assert.equal(harness.session.state, STATES.COMPLETE);
  } finally {
    await harness.close();
  }
});

function claudeCodeHookSignal(event: string, payload: Record<string, unknown>) {
  const hooks = claudeCode.hooks;
  assert.ok(hooks);
  const signal = hooks.mapSignal(event, payload);
  assert.ok(signal);
  const promptKind = hooks.mapPromptKind(event, payload);
  const confidence = hooks.mapConfidence(event, payload);
  return { signal, source: 'hook' as const, event, payload, ts: Date.now(), ...(promptKind ? { promptKind } : {}), ...(confidence ? { confidence } : {}) };
}

test('a Claude Code login failure waits as sign-in through the /login keystrokes, and auth_success ends the wait', async () => {
  const session = new Session({ id: SESSION_ID, name: 'login lane', path: process.cwd(), titleStabilizationMs: 40 });
  session.state = STATES.RUNNING;
  session.ingestHookSignal(claudeCodeHookSignal('StopFailure', { hook_event_name: 'StopFailure', error: 'authentication_failed' }));
  assert.equal(session.state, STATES.WAITING);
  assert.equal(session._pendingPromptKind, SIGN_IN_PROMPT_KIND);
  const harness = await bootHarness(session);
  try {
    await harness.sendInput('/login');
    await harness.sendInput('\r');
    await harness.sendInput('1');
    await harness.sendInput(ESCAPE);
    assert.equal(harness.session.state, STATES.WAITING);
    assert.equal(harness.session._pendingPromptKind, SIGN_IN_PROMPT_KIND);
    harness.session.ingestHookSignal(claudeCodeHookSignal('Notification', { hook_event_name: 'Notification', notification_type: 'auth_success' }));
    await waitUntil(() => harness.session.state !== STATES.WAITING);
    assert.equal(harness.session.state, STATES.COMPLETE);
    assert.equal(harness.session._pendingPromptKind, null);
  } finally {
    await harness.close();
  }
});

test('a Claude Code sign-in outside a login wait leaves an idle or permission-waiting session as it was', async () => {
  const idleSession = new Session({ id: SESSION_ID, name: 'idle lane', path: process.cwd(), statusConflictMs: 20 });
  idleSession.state = STATES.IDLE;
  const permissionSession = new Session({ id: SESSION_ID, name: 'permission lane', path: process.cwd(), statusConflictMs: 20 });
  permissionSession.state = STATES.RUNNING;
  permissionSession.ingestHookSignal(claudeCodeHookSignal('Notification', { hook_event_name: 'Notification', notification_type: 'permission_prompt' }));
  assert.equal(permissionSession.state, STATES.WAITING);
  const signInSignal = claudeCodeHookSignal('Notification', { hook_event_name: 'Notification', notification_type: 'auth_success' });
  idleSession.ingestHookSignal(signInSignal);
  permissionSession.ingestHookSignal(signInSignal);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(idleSession.state, STATES.IDLE);
  assert.equal(permissionSession.state, STATES.WAITING);
  idleSession.destroy();
  permissionSession.destroy();
});

test('a keystroke on a title-only agent card still ends WAITING', async () => {
  const adapter = createCustomAdapter({ id: 'opencode', label: 'OpenCode', command: 'opencode', args: [] });
  const session = new Session({ id: SESSION_ID, name: 'title lane', path: process.cwd(), adapter });
  session.state = STATES.WAITING;
  const harness = await bootHarness(session);
  try {
    await harness.sendInput(ARROW_DOWN);
    assert.equal(harness.session.state, STATES.RUNNING);
  } finally {
    await harness.close();
  }
});

test('a control socket from a hub on an older release is refused and never counts as a dashboard viewer', async () => {
  const server = http.createServer();
  const webSockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor: () => [boundPort(server)],
    tokenMatches: () => true,
    getSession: () => null,
    logger: { warn: () => {} },
  });
  server.on('upgrade', (request, socket, head) => webSockets.handleUpgrade(request, socket, head));
  await listenOnLoopback(server);
  const origin = `http://127.0.0.1:${boundPort(server)}`;
  const hubSocket = new WebSocket(`ws://127.0.0.1:${boundPort(server)}/control?token=t`, { headers: { origin, 'x-glimmervoid-role': 'hub' } });
  try {
    const hubStatusCode = await new Promise<number | null>((resolve) => {
      hubSocket.once('open', () => resolve(null));
      hubSocket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? null));
      hubSocket.once('error', () => resolve(-1));
    });
    assert.equal(hubStatusCode, 410);
    assert.equal(webSockets.viewerControlClientCount(), 0);
    assert.equal(webSockets.isViewerConnected(), false);
  } finally {
    hubSocket.terminate();
    for (const client of webSockets.controlWss.clients) client.terminate();
    webSockets.controlWss.close();
    server.closeAllConnections();
    await closeServer(server);
  }
});

async function strayUpgradeOutcome({ hasOtherUpgradeListener }: { hasOtherUpgradeListener: boolean }): Promise<string> {
  const server = http.createServer();
  const webSockets = createBackendWebSockets({
    hasOtherUpgradeListener,
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor: () => [boundPort(server)],
    tokenMatches: () => false,
    getSession: () => null,
    logger: { warn: () => {} },
  });
  const upgradeSockets: Duplex[] = [];
  server.on('upgrade', (request, socket, head) => {
    upgradeSockets.push(socket);
    webSockets.handleUpgrade(request, socket, head);
  });
  await listenOnLoopback(server);
  const strayRequest = http.request({ host: '127.0.0.1', port: boundPort(server), path: '/no-such-route', headers: { connection: 'Upgrade', upgrade: 'websocket', host: 'attacker.example' } });
  try {
    const closedBy = await new Promise<string>((resolve) => {
      const holdTimer = setTimeout(() => resolve('still open after 1 s'), 1000);
      const settle = (outcome: string) => { clearTimeout(holdTimer); resolve(outcome); };
      strayRequest.once('error', () => settle('closed by server'));
      strayRequest.once('close', () => settle('closed by server'));
      strayRequest.once('response', () => settle('closed by server'));
      strayRequest.end();
    });
    return closedBy;
  } finally {
    strayRequest.destroy();
    for (const socket of upgradeSockets) socket.destroy();
    webSockets.controlWss.close();
    server.closeAllConnections();
    await closeServer(server);
  }
}

test('an upgrade to a path the backend has no route for is closed at once when no other listener shares the server', async () => {
  assert.equal(await strayUpgradeOutcome({ hasOtherUpgradeListener: false }), 'closed by server');
});

test('an upgrade to a path the backend has no route for is left to the other upgrade listener sharing the server (Vite HMR)', async () => {
  assert.equal(await strayUpgradeOutcome({ hasOtherUpgradeListener: true }), 'still open after 1 s');
});

test('a terminal socket the server refuses survives an oversized frame sent before the close completes', async () => {
  const uncaughtMessages: string[] = [];
  const recordUncaught = (error: Error): void => {
    uncaughtMessages.push(error.message);
  };
  process.on('uncaughtException', recordUncaught);
  const webSockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor: () => [],
    tokenMatches: () => true,
    getSession: () => null,
    logger: { warn: () => {} },
  });
  webSockets.attachDataConnection();
  let markServerSideClosed = (): void => {};
  const serverSideClosed = new Promise<void>((resolve) => {
    markServerSideClosed = resolve;
  });
  const server = http.createServer();
  server.on('upgrade', (request, socket, head) => {
    webSockets.dataWss.handleUpgrade(request, socket, head, (webSocket) => {
      webSocket.once('close', () => setImmediate(markServerSideClosed));
      webSockets.dataWss.emit('connection', webSocket, request);
    });
  });
  await listenOnLoopback(server);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${boundPort(server)}/terminals/${SESSION_ID}`);
    client.on('error', () => {});
    client.once('open', () => client.send('x'.repeat(3 * 1024 * 1024)));
    await serverSideClosed;
    assert.deepEqual(uncaughtMessages, []);
  } finally {
    process.off('uncaughtException', recordUncaught);
    webSockets.dataWss.close();
    server.closeAllConnections();
    await closeServer(server);
  }
});

test('reminds once for a seen but unanswered question and cancels when the operator types', async (context) => {
  const session = new Session({ id: SESSION_ID, name: 'overdue', path: process.cwd() });
  const notificationManager = new NotificationManager();
  const harness = await bootHarness(session, notificationManager);
  context.after(async () => { context.mock.timers.reset(); await harness.close(); notificationManager.destroy(); });
  const alerts: string[] = [];
  notificationManager.registerChannel('web', (_id, _category, message) => { alerts.push(message); });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  session.state = STATES.RUNNING;
  session.terminalPrompt.noteAsked({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Keep working?', options: [{ label: 'Yes' }, { label: 'No' }] }] } });
  session.transition('prompt_detected');
  assert.equal(session.state, STATES.WAITING);
  notificationManager.acknowledge(session.id);
  session.raiseAttention('child-kept', 'Work saved');
  alerts.length = 0;
  context.mock.timers.tick(299_999);
  assert.deepEqual(alerts, []);
  context.mock.timers.tick(1);
  assert.deepEqual(alerts, ['overdue: A question is waiting in Display']);
  context.mock.timers.tick(300_000);
  assert.equal(alerts.length, 1);
  notificationManager.acknowledge(session.id);
  session.transition('user_input');
  session.terminalPrompt.noteAsked({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Stop?', options: [{ label: 'Stop' }, { label: 'Continue' }] }] } });
  session.transition('prompt_detected');
  notificationManager.acknowledge(session.id);
  session.terminalPrompt.noteOperatorKeystroke();
  alerts.length = 0;
  context.mock.timers.tick(300_000);
  assert.deepEqual(alerts, []);
});
