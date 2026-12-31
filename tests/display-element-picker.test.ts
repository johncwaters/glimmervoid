import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  INITIAL_PICKER_STATE,
  INITIAL_REPLY_STATE,
  choiceOptionForDigitKey,
  displayHasInteractiveOptions,
  pickerBarKeyAction,
  reducePickerState,
  reduceReplyState,
  shownChoiceLabelOf,
} from '../public/focus-view/display-pane-core.ts';
import {
  INITIAL_SKETCH_STATE,
  canvasPointFromClient,
  reduceSketchState,
} from '../public/focus-view/display-sketch-core.ts';
import { createBackendHttpApp } from '../server/backend/backend-http.ts';
import { DISPLAY_ELEMENT_PICKER_SCRIPT } from '../server/core/display-element-picker-core.ts';
import { previewBasePath } from '../server/core/preview-proxy-core.ts';
import { createSessionDisplays } from '../server/session/session-displays.ts';
import { createWhiteboardAssetStore } from '../server/whiteboard/whiteboard-assets.ts';
import { Session } from '../session/sessions.ts';
import {
  DISPLAY_PICKER_ARMED_MESSAGE,
  DISPLAY_PICKER_CANCEL_MESSAGE,
  DISPLAY_PICKER_MODE_MESSAGE,
  DISPLAY_PICKER_PICKED_MESSAGE,
  DisplayPickerPickedMessage,
  displayHasPickablePage,
} from '../shared/contracts/session-displays.ts';
import { BOARD_PAGE_PANE_QUERY, boardPagePath } from '../shared/contracts/whiteboard.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import { capturingPty } from './helpers/fake-pty.ts';

const SESSION_ID = '11111111-2222-3333-4444-555555555555';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

interface ReplyFrame {
  type: string;
  requestId?: string;
  ok?: boolean;
  error?: string;
}

async function createDeliverFixture({ startLive }: { startLive: boolean }) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'display-picker-ctrl-'));
  const boardsRoot = path.join(workDir, 'boards');
  const pageFile = path.join(workDir, 'card.html');
  await fs.writeFile(pageFile, '<!doctype html><button data-testid="buy">Buy</button>', 'utf8');
  const assets = createWhiteboardAssetStore({ boardsRoot, logger: { warn: () => {} } });
  await assets.loaded;
  const frameSecret = crypto.randomBytes(32);
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    ingestFile: (sourcePath, sessionId) => assets.ingestFile(sourcePath, sessionId),
    memberPathsOf: (assetId) => assets.memberPathsOf(assetId),
    previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }),
    probePreview: async () => null,
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });
  const writes: string[] = [];
  const session = new Session({
    id: SESSION_ID,
    name: 'demo',
    path: workDir,
    agent: 'claude-code',
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: () => capturingPty(writes),
  });
  if (startLive) {
    await session.start();
    session.transition('first_output');
  }
  const server = createControlServer(controlDeps({ projects: [] }, {
    sessions: new Map([[SESSION_ID, session]]),
    sessionDisplays: displays,
  }));
  const client = connectControl<ReplyFrame>(server);
  return {
    workDir,
    session,
    displays,
    writes,
    send: (message: Record<string, unknown>): ReplyFrame | undefined => {
      client.send(message);
      return client.sent.at(-1);
    },
    cleanup: async () => {
      session.destroy();
      await displays.stop();
      await fs.rm(workDir, { recursive: true, force: true });
    },
  };
}

test('file-backed Display pages inject the shared picker script while whiteboard pages stay untouched', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'display-picker-http-'));
  const boardsRoot = path.join(workDir, 'boards');
  const pageFile = path.join(workDir, 'sample.html');
  await fs.writeFile(pageFile, '<!doctype html><html><body><button id="save">Save</button></body></html>', 'utf8');
  const assets = createWhiteboardAssetStore({ boardsRoot, logger: { warn: () => {} } });
  await assets.loaded;
  const ingested = await assets.ingestFile(pageFile, SESSION_ID);
  assert.equal(ingested.ok, true);
  if (!ingested.ok) return;

  const dashboard = http.createServer(createBackendHttpApp({
    staticDir: null,
    remote: { allowedOrigins: [] },
    remoteAuth: {
      httpMiddleware: (_request, _response, next) => { next(); },
      mountPairRoutes: () => {},
    },
    allowedHosts: [],
    listenerPortsFor: (socket) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []),
    pageToken: 'picker-page-token',
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    getWhiteboardAssets: () => assets,
    frameSecret: crypto.randomBytes(32),
    isPreviewShown: () => false,
    logger: { warn: () => {} },
  }));
  const port = await listen(dashboard);
  t.after(async () => {
    dashboard.close();
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}${boardPagePath(ingested.media)}`;
  const paneResponse = await fetch(`${baseUrl}?${BOARD_PAGE_PANE_QUERY}`);
  assert.equal(paneResponse.status, 200);
  const paneHtml = await paneResponse.text();
  assert.ok(paneHtml.includes(DISPLAY_PICKER_MODE_MESSAGE), 'Display pane page injects picker mode listener');
  assert.ok(paneHtml.includes(DISPLAY_PICKER_PICKED_MESSAGE), 'Display pane page injects picker picked event');
  assert.ok(paneHtml.includes(DISPLAY_PICKER_CANCEL_MESSAGE), 'Display pane page injects picker cancel event');

  const boardResponse = await fetch(baseUrl);
  assert.equal(boardResponse.status, 200);
  const boardHtml = await boardResponse.text();
  assert.ok(!boardHtml.includes(DISPLAY_PICKER_MODE_MESSAGE), 'Whiteboard page does not receive the Display picker script');
});

test('session-display-pick-deliver rejects invalid bounds, control characters, missing shown Display pages, and dead terminals', async (t) => {
  const fixture = await createDeliverFixture({ startLive: false });
  t.after(fixture.cleanup);

  const invalidTag = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-bad-tag', id: SESSION_ID, selector: '#ok', tag: 'BUTTON!', submit: true });
  assert.equal(invalidTag?.type, 'session-display-pick-deliver-result');
  assert.equal(invalidTag?.ok, false);

  const oversizedSelector = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-long', id: SESSION_ID, selector: 'a'.repeat(301), tag: 'button', submit: true });
  assert.equal(oversizedSelector?.ok, false);

  const controlSelector = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-ctrl', id: SESSION_ID, selector: '\x07', tag: 'button', submit: false });
  assert.equal(controlSelector?.ok, false);

  const c1Snippet = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-c1', id: SESSION_ID, selector: '#ok', tag: 'button', textSnippet: '`\u0080`\u0080`', submit: false });
  assert.equal(c1Snippet?.ok, false);

  const withoutPage = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-no-page', id: SESSION_ID, selector: '#buy', tag: 'button', submit: true });
  assert.equal(withoutPage?.ok, false);
  assert.match(withoutPage?.error ?? '', /no Display page shown/);

  const shown = await fixture.displays.handle({ id: SESSION_ID, cwd: fixture.workDir }, {
    command: 'show',
    title: 'Preview',
    root: 'page',
    elements: { page: { type: 'page', path: 'card.html', alt: 'Card' } },
  });
  assert.equal(shown.ok, true);
  assert.equal(fixture.displays.hasShownPage(SESSION_ID), true);

  const deadTerminal = fixture.send({ type: 'session-display-pick-deliver', requestId: 'r-dead', id: SESSION_ID, selector: '[data-testid="buy"]', tag: 'button', submit: true });
  assert.equal(deadTerminal?.ok, false);
  assert.match(deadTerminal?.error ?? '', /no live terminal/);
});

test('session-display-pick-deliver drives real Session PTY submit: true with CR and submit: false without CR while masking YAML, PEM, and vault secrets', async (t) => {
  const fixture = await createDeliverFixture({ startLive: true });
  t.after(fixture.cleanup);
  fixture.session.maskDeliveredSecretValues(['CANARY_VAULT_SECRET_998877']);
  const shown = await fixture.displays.handle({ id: SESSION_ID, cwd: fixture.workDir }, {
    command: 'show',
    title: 'Preview',
    root: 'page',
    elements: { page: { type: 'page', path: 'card.html', alt: 'Card' } },
  });
  assert.equal(shown.ok, true);

  const submitted = once(fixture.session, 'delivered-input');
  const sendReply = fixture.send({
    type: 'session-display-pick-deliver',
    requestId: 'r-send',
    id: SESSION_ID,
    selector: '[data-testid="buy"]',
    tag: 'button',
    textSnippet: '```\nsecret: |\n  CANARY_YAML_SECRET_776655\nCANARY_VAULT_SECRET_998877',
    note: 'Make this green',
    submit: true,
  });
  assert.equal(sendReply?.ok, true);
  await submitted;
  assert.ok(fixture.writes.includes('\r'), 'Send (submit: true) writes CR to the real PTY');
  const sentPayload = fixture.writes.join('');
  assert.ok(!sentPayload.includes('CANARY_YAML_SECRET_776655'), 'multi-line YAML secret is masked before flattening');
  assert.ok(!sentPayload.includes('CANARY_VAULT_SECRET_998877'), 'session vault secret is masked');
  assert.match(sentPayload, /````picked-element\nselector: \[data-testid="buy"\]\ntag: button\ntext: ``` /);
  assert.match(sentPayload, /\n````\n\nMake this green/);

  const followUpSubmitted = once(fixture.session, 'delivered-input');
  assert.equal(fixture.session.deliverOperatorText('Follow up').ok, true);
  await followUpSubmitted;

  const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pasteStart = fixture.writes.length;
  const pasteReply = fixture.send({
    type: 'session-display-pick-deliver',
    requestId: 'r-paste',
    id: SESSION_ID,
    selector: '#checkout',
    tag: 'a',
    textSnippet: `${pemHeader}\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDa1234567890ab`,
    submit: false,
  });
  assert.equal(pasteReply?.ok, true);
  assert.equal(fixture.session.hasPendingPaste(), false, 'Paste settles immediately without queuing');
  const pasteWrites = fixture.writes.slice(pasteStart);
  assert.ok(!pasteWrites.includes('\r'), 'Paste (submit: false) does not write CR');
  const pastedPayload = pasteWrites.join('');
  assert.ok(!pastedPayload.includes('MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDa1234567890ab'), 'PEM body is masked before flattening');
  assert.match(pastedPayload, /```picked-element\nselector: #checkout\ntag: a\ntext: /);
});

test('guest picker script stays in sync on null-target clicks and emits schema-valid picked payloads', () => {
  const listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
  const posted: unknown[] = [];
  const dashboard = { postMessage: (msg: unknown) => { posted.push(msg); } };
  const makeNode = () => ({ style: { cssText: '', display: '' }, textContent: '', setAttribute: () => {}, hasAttribute: () => false, remove: () => {}, append: () => {}, attachShadow: () => ({ append: () => {} }) });
  const root = makeNode();
  const button = { nodeType: 1, tagName: 'BUTTON', id: 'save-btn', classList: [], getAttribute: () => null, hasAttribute: () => false, innerText: 'Save\nNow', parentElement: null };
  let hit: unknown = null;
  const scriptCode = DISPLAY_ELEMENT_PICKER_SCRIPT.toString('utf8').replace(/^<script>|<\/script>$/g, '');
  const guestContext = vm.createContext({
    parent: dashboard,
    innerWidth: 800,
    innerHeight: 600,
    CSS: { escape: (value: string) => value },
    document: {
      documentElement: root,
      head: root,
      createElement: makeNode,
      elementFromPoint: () => hit,
      querySelectorAll: (selector: string) => (selector === '#save-btn' ? [button] : []),
    },
    addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
  });
  vm.runInContext(scriptCode, guestContext);
  vm.runInContext(scriptCode, guestContext);
  const fire = (type: string, event: Record<string, unknown>) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  fire('message', { source: dashboard, data: { type: DISPLAY_PICKER_MODE_MESSAGE, active: true } });
  assert.equal(JSON.stringify(posted.splice(0)), JSON.stringify([{ type: DISPLAY_PICKER_ARMED_MESSAGE }]), 'a script run twice in one document arms once');
  let prevented = false;
  fire('click', { clientX: 1, clientY: 1, target: { nodeType: 9 }, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
  assert.equal(prevented, true);
  assert.equal(posted.length, 0, 'null-target click leaves picking active without posting');

  hit = button;
  fire('click', { clientX: 10, clientY: 10, target: button, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(posted.length, 1, 'one click posts one pick');
  const parsed = DisplayPickerPickedMessage.safeParse(posted[0]);
  assert.equal(parsed.success, true, 'emitted payload satisfies DisplayPickerPickedMessage schema');
});

test('picker state reducer and key actions enforce idle, picking, picked, and delivering transitions', () => {
  let state = reducePickerState(INITIAL_PICKER_STATE, { type: 'toggle' });
  assert.equal(state.phase, 'picking');
  state = reducePickerState(state, { type: 'failed', error: 'This page cannot be picked.' });
  state = reducePickerState(state, { type: 'armed' });
  assert.equal(state.error, '', 'a page that arms after the timeout clears the cannot-be-picked error');
  state = reducePickerState(state, { type: 'pick', picked: { selector: '#buy', tag: 'button', textSnippet: 'Buy' } });
  assert.equal(state.phase, 'picked');
  state = reducePickerState(state, { type: 'set-note', note: 'Center it' });
  assert.equal(state.note, 'Center it');
  state = reducePickerState(state, { type: 'submit' });
  assert.equal(state.phase, 'delivering');
  state = reducePickerState(state, { type: 'failed', error: 'offline' });
  assert.equal(state.phase, 'picked');
  assert.equal(state.error, 'offline');
  state = reducePickerState(state, { type: 'reset' });
  assert.equal(state.phase, 'idle');
  assert.equal(pickerBarKeyAction('Escape', false), 'cancel');
  assert.equal(pickerBarKeyAction('Enter', false), 'send');
  assert.equal(pickerBarKeyAction('Enter', true), null);
  assert.equal(displayHasPickablePage(null), false);

  let replyState = reduceReplyState(INITIAL_REPLY_STATE, { type: 'submit' });
  assert.equal(replyState.phase, 'delivering');
  replyState = reduceReplyState(replyState, { type: 'delivered' });
  assert.equal(replyState.phase, 'delivered');
  replyState = reduceReplyState(replyState, { type: 'submit' });
  assert.equal(replyState.phase, 'delivering');
  replyState = reduceReplyState(replyState, { type: 'failed', error: 'busy' });
  assert.equal(replyState.phase, 'idle');
  assert.equal(replyState.error, 'busy');
  replyState = reduceReplyState(replyState, { type: 'reset' });
  assert.equal(replyState.error, '');
  const sampleDisplay = {
    title: 'Pick',
    root: 'c',
    postedAt: 1,
    elements: {
      c: { type: 'choices' as const, options: [{ label: 'Alpha' }, { label: 'Beta' }] },
    },
  };
  assert.equal(displayHasInteractiveOptions(sampleDisplay), true);
  assert.equal(displayHasInteractiveOptions(null), false);
  assert.deepEqual(choiceOptionForDigitKey(sampleDisplay, '2'), { index: 2, label: 'Beta' });
  assert.equal(choiceOptionForDigitKey(sampleDisplay, '9'), null);

  let sketch = reduceSketchState(INITIAL_SKETCH_STATE, { type: 'toggle' });
  assert.equal(sketch.phase, 'open');
  sketch = reduceSketchState(sketch, { type: 'add-stroke', stroke: [{ x: 10, y: 20 }] });
  assert.equal(sketch.strokes.length, 1);
  sketch = reduceSketchState(sketch, { type: 'submit' });
  assert.equal(sketch.phase, 'uploading');
  sketch = reduceSketchState(sketch, { type: 'failed', error: 'offline' });
  assert.equal(sketch.phase, 'open');
  assert.equal(sketch.error, 'offline');
  sketch = reduceSketchState(sketch, { type: 'undo' });
  assert.equal(sketch.strokes.length, 0);
  sketch = reduceSketchState(sketch, { type: 'close' });
  assert.equal(sketch.phase, 'closed');
  assert.deepEqual(canvasPointFromClient({ left: 10, top: 20, width: 320, height: 140 }, 170, 90), { x: 320, y: 140 });
});

test('session-display-reply-deliver formats and delivers choice, compare, and neither replies', async (t) => {
  const fixture = await createDeliverFixture({ startLive: true });
  t.after(fixture.cleanup);

  const cases: readonly { payload: Record<string, unknown>; expected: RegExp }[] = [
    { payload: { kind: 'choice', index: 2, label: 'Compact layout' }, expected: /Display reply \(choice 2\): Compact layout/ },
    { payload: { kind: 'compare', label: 'Roomy density' }, expected: /Display reply \(compare\): Prefer Roomy density/ },
    { payload: { kind: 'neither' }, expected: /None of these options work/ },
  ];

  for (const [index, entry] of cases.entries()) {
    const start = fixture.writes.length;
    const delivered = once(fixture.session, 'delivered-input');
    const reply = fixture.send({
      type: 'session-display-reply-deliver',
      requestId: `r-reply-${index}`,
      id: SESSION_ID,
      ...entry.payload,
    });
    assert.equal(reply?.type, 'session-display-reply-deliver-result');
    assert.equal(reply?.ok, true);
    await delivered;
    assert.match(fixture.writes.slice(start).join(''), entry.expected);
  }
});

test('a recommended choice shows its label without the mark its tag repeats', () => {
  assert.equal(shownChoiceLabelOf({ label: 'Keep one store (Recommended)', recommended: true }), 'Keep one store');
  assert.equal(shownChoiceLabelOf({ label: 'Keep one store', recommended: true }), 'Keep one store');
  assert.equal(shownChoiceLabelOf({ label: 'Keep one store (Recommended)' }), 'Keep one store (Recommended)', 'without the tag the mark is the only sign');
  assert.equal(shownChoiceLabelOf({ label: '(Recommended)', recommended: true }), '(Recommended)', 'a label is never left empty');
});
