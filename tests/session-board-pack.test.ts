import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { HostToPanel, PanelToHost } from '../shared/contracts/pack-bridge.ts';
import { STATES } from '../shared/states.ts';
import { servedPackFile } from '../server/packs/core/pack-page-core.ts';
import { previewSampleTopics, previewThemes } from '../server/packs/core/pack-preview-core.ts';
import { readPackDir } from '../server/packs/pack-files.ts';

const PACK_DIR = path.join(import.meta.dirname, '..', 'examples', 'packs', 'session-board');

type DomElement = {
  tagName: string;
  className: string;
  textContent: string;
  type?: string;
  dataset: Record<string, string>;
  style: Record<string, string> & { setProperty: (name: string, value: string) => void };
  attributes: Record<string, string>;
  children: DomElement[];
  listeners: Record<string, Array<() => void>>;
  lastFocusOptions: { preventScroll?: boolean } | null;
  append: (...nodes: DomElement[]) => void;
  replaceChildren: (...nodes: DomElement[]) => void;
  setAttribute: (name: string, value: string) => void;
  addEventListener: (event: string, listener: () => void) => void;
  focus: (options?: { preventScroll?: boolean }) => void;
  click: () => void;
};

function makeElement(
  tagName: string,
  onFocus: (element: DomElement) => void,
  onReplaceChildren?: () => void,
  className = '',
  textContent = '',
): DomElement {
  const styleProperties: Record<string, string> = {};
  const style = Object.assign(styleProperties, {
    setProperty(name: string, value: string) {
      styleProperties[name] = value;
    },
  });
  return {
    tagName,
    className,
    textContent,
    dataset: {},
    style,
    attributes: {},
    children: [],
    listeners: {},
    lastFocusOptions: null,
    append(...nodes: DomElement[]) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes: DomElement[]) {
      onReplaceChildren?.();
      this.children = [...nodes];
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    },
    addEventListener(event: string, listener: () => void) {
      this.listeners[event] ??= [];
      this.listeners[event].push(listener);
    },
    focus(options?: { preventScroll?: boolean }) {
      this.lastFocusOptions = options ?? {};
      onFocus(this);
    },
    click() {
      for (const listener of this.listeners.click ?? []) listener();
    },
  };
}

function extractInlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
}

async function fetchServedPanelHtml() {
  const readPack = await readPackDir(PACK_DIR, process.env);
  assert.ok(readPack.ok, 'session-board pack reads cleanly');
  const server = http.createServer((_request, response) => {
    const body = servedPackFile('panel/index.html', readPack.pack.filesByPath);
    if (!body) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected numeric port');
  try {
    const httpResponse = await fetch(`http://127.0.0.1:${address.port}/panel/index.html`);
    assert.equal(httpResponse.status, 200);
    return { pack: readPack.pack, html: await httpResponse.text() };
  } finally {
    server.close();
  }
}

function lanesById(board: DomElement): Record<string, { count: string; cards: DomElement[]; emptyText: string | null }> {
  const grouped: Record<string, { count: string; cards: DomElement[]; emptyText: string | null }> = {};
  for (const lane of board.children) {
    const laneId = lane.dataset.lane;
    const countNode = lane.children[0].children[1];
    const cardsContainer = lane.children[1];
    const cards = cardsContainer.children.filter((child) => child.tagName === 'article');
    const emptyNode = cardsContainer.children.find((child) => child.className === 'lane-empty');
    grouped[laneId] = { count: countNode.textContent, cards, emptyText: emptyNode ? emptyNode.textContent : null };
  }
  return grouped;
}

test('session-board served panel groups all states into four Kanban lanes, sorts cards, retains keyboard focus across updates, falls back for blank names, and opens sessions on click', async () => {
  const { pack, html } = await fetchServedPanelHtml();
  let activeElement: DomElement | null = null;
  let iframeHasFocus = true;
  let focusCallsWhileUnfocused = 0;
  const setFocused = (element: DomElement) => {
    if (!iframeHasFocus) focusCallsWhileUnfocused += 1;
    iframeHasFocus = true;
    activeElement = element;
  };
  const body = makeElement('body', setFocused);
  activeElement = body;
  const summary = makeElement('p', setFocused, undefined, 'summary');
  const board = makeElement('main', setFocused, () => {
    activeElement = body;
  }, 'board');
  const documentElement = makeElement('html', setFocused);
  const outboundMessages: unknown[] = [];
  const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const parentWindow = {
    postMessage(message: unknown) {
      outboundMessages.push(message);
    },
  };

  const sandboxDocument = {
    documentElement,
    body,
    get activeElement() {
      return activeElement;
    },
    hasFocus() {
      return iframeHasFocus;
    },
    getElementById(id: string) {
      if (id === 'summary') return summary;
      if (id === 'board') return board;
      return null;
    },
    createElement(tagName: string) {
      return makeElement(tagName, setFocused);
    },
    createTextNode(text: string) {
      return makeElement('#text', setFocused, undefined, '', text);
    },
  };

  const sandboxWindow = {
    parent: parentWindow,
    addEventListener(event: string, listener: (event: { source: unknown; data: unknown }) => void) {
      if (event === 'message') messageListeners.push(listener);
    },
    removeEventListener(event: string, listener: (event: { source: unknown; data: unknown }) => void) {
      if (event !== 'message') return;
      const index = messageListeners.indexOf(listener);
      if (index !== -1) messageListeners.splice(index, 1);
    },
  };

  const scripts = extractInlineScripts(html);
  assert.equal(scripts.length, 2, 'served page inlines bridge helper and panel.js');
  const context = vm.createContext({ window: sandboxWindow, document: sandboxDocument });
  for (const script of scripts) vm.runInContext(script, context);

  const sendFromHost = (message: unknown) => {
    const parsed = HostToPanel.parse(message);
    for (const listener of [...messageListeners]) listener({ source: parentWindow, data: parsed });
  };

  assert.equal(outboundMessages.length, 1);
  assert.deepEqual(PanelToHost.parse(outboundMessages[0]), { v: 1, kind: 'subscribe', topics: ['sessions', 'attention', 'focus', 'theme'] });

  const sampleTheme = previewThemes(pack)[0];
  sendFromHost({ v: 1, kind: 'hello', granted: ['sessions', 'attention', 'focus', 'theme'] });
  sendFromHost({ v: 1, kind: 'topic', topic: 'theme', data: { id: sampleTheme.id, colors: sampleTheme.colors } });
  assert.equal(documentElement.style['--bg'], sampleTheme.colors['--bg']);

  const allSessions = [
    ...Object.values(STATES).map((state, index) => ({
      id: `session-${state}`,
      name: `Task ${state}`,
      agent: 'claude-code',
      state,
      stateSinceMs: 1_000 + index * 100,
      project: '/tmp/repo',
    })),
    {
      id: 'session-FUTURE',
      name: 'Future state',
      agent: null,
      state: 'FUTURE_UNKNOWN',
      stateSinceMs: 500,
      project: null,
    },
  ];
  sendFromHost({ v: 1, kind: 'topic', topic: 'sessions', data: { sessions: allSessions } });
  const allStateLanes = lanesById(board);
  assert.deepEqual(Object.keys(allStateLanes), ['needs-you', 'working', 'ready', 'idle']);
  assert.deepEqual(allStateLanes['needs-you'].cards.map((card) => card.dataset.sessionId), ['session-FAILED', 'session-WAITING']);
  assert.deepEqual(allStateLanes.working.cards.map((card) => card.dataset.sessionId), ['session-RUNNING', 'session-STARTING', 'session-INITIALIZING']);
  assert.deepEqual(allStateLanes.ready.cards.map((card) => card.dataset.sessionId), ['session-COMPLETE']);
  assert.deepEqual(allStateLanes.idle.cards.map((card) => card.dataset.sessionId), ['session-DONE', 'session-IDLE', 'session-DORMANT', 'session-FUTURE']);

  sendFromHost({
    v: 1,
    kind: 'topic',
    topic: 'sessions',
    data: {
      sessions: [
        { id: 'wait-new', name: 'Wait new', agent: null, state: STATES.WAITING, stateSinceMs: 3_000, project: null },
        { id: 'wait-old', name: 'Wait old', agent: null, state: STATES.WAITING, stateSinceMs: 1_000, project: null },
        { id: 'fail-new', name: 'Fail new', agent: null, state: STATES.FAILED, stateSinceMs: 4_000, project: null },
        { id: 'fail-old', name: 'Fail old', agent: null, state: STATES.FAILED, stateSinceMs: 2_000, project: null },
        { id: 'run-old', name: 'Run old', agent: null, state: STATES.RUNNING, stateSinceMs: 1_000, project: null },
        { id: 'run-new', name: 'Run new', agent: null, state: STATES.RUNNING, stateSinceMs: 5_000, project: null },
      ],
    },
  });
  const sortedLanes = lanesById(board);
  assert.deepEqual(sortedLanes['needs-you'].cards.map((card) => card.dataset.sessionId), ['fail-old', 'fail-new', 'wait-old', 'wait-new']);
  assert.deepEqual(sortedLanes.working.cards.map((card) => card.dataset.sessionId), ['run-new', 'run-old']);
  assert.equal(sortedLanes.ready.count, '0');
  assert.equal(sortedLanes.ready.emptyText, 'No sessions');

  const sample = previewSampleTopics(1_700_000_000_000, 0);
  sendFromHost({ v: 1, kind: 'topic', topic: 'attention', data: sample.attention });
  sendFromHost({ v: 1, kind: 'topic', topic: 'focus', data: sample.focus });
  sendFromHost({ v: 1, kind: 'topic', topic: 'sessions', data: sample.sessions });
  assert.equal(summary.textContent, '7 sessions: 1 waiting, 1 failed, 1 finished');
  const previewLanes = lanesById(board);
  assert.equal(previewLanes['needs-you'].count, '2');
  assert.equal(previewLanes.working.count, '3');
  assert.equal(previewLanes.ready.count, '1');
  assert.equal(previewLanes.idle.count, '1');

  const focusedCard = previewLanes.working.cards.find((card) => card.dataset.sessionId === 'sample-1');
  assert.ok(focusedCard);
  assert.equal(focusedCard.className, 'session focused');
  const openButton = focusedCard.children[0];
  assert.equal(openButton.tagName, 'button');
  assert.equal(openButton.attributes['aria-current'], 'true');

  openButton.focus();
  assert.equal(sandboxDocument.activeElement, openButton);
  sendFromHost({ v: 1, kind: 'topic', topic: 'attention', data: { waiting: 2, failed: 1, finished: 1 } });
  assert.equal(summary.textContent, '7 sessions: 2 waiting, 1 failed, 1 finished');
  assert.equal(sandboxDocument.activeElement, openButton, 'attention update preserves focused button node');
  openButton.click();
  assert.deepEqual(PanelToHost.parse(outboundMessages.at(-1)), { v: 1, kind: 'open', target: { sessionId: 'sample-1' } });

  const movedSessions = sample.sessions.sessions.map((session) =>
    session.id === 'sample-1' ? { ...session, state: STATES.COMPLETE } : session,
  );
  sendFromHost({ v: 1, kind: 'topic', topic: 'sessions', data: { sessions: movedSessions } });
  const restoredButton = sandboxDocument.activeElement;
  assert.ok(restoredButton && restoredButton !== openButton);
  assert.equal(restoredButton.tagName, 'button');
  assert.equal(restoredButton.dataset.sessionId, 'sample-1');
  assert.equal(restoredButton.lastFocusOptions?.preventScroll, true);
  restoredButton.click();
  assert.deepEqual(PanelToHost.parse(outboundMessages.at(-1)), { v: 1, kind: 'open', target: { sessionId: 'sample-1' } });

  iframeHasFocus = false;
  sendFromHost({ v: 1, kind: 'topic', topic: 'sessions', data: { sessions: movedSessions } });
  sendFromHost({ v: 1, kind: 'topic', topic: 'focus', data: { sessionId: 'sample-1', view: 'usage' } });
  assert.equal(iframeHasFocus, false, 'updates while iframe is unfocused must not steal focus back from parent');
  assert.equal(focusCallsWhileUnfocused, 0);
  iframeHasFocus = true;

  sendFromHost({
    v: 1,
    kind: 'topic',
    topic: 'sessions',
    data: {
      sessions: [
        { id: '0', name: '', agent: null, state: STATES.IDLE, stateSinceMs: 3_000, project: null },
        { id: 'blank-1', name: '   ', agent: null, state: STATES.IDLE, stateSinceMs: 2_000, project: null },
        { id: '', name: '', agent: null, state: STATES.IDLE, stateSinceMs: 1_000, project: null },
      ],
    },
  });
  const blankNameCards = lanesById(board).idle.cards;
  assert.deepEqual(
    blankNameCards.map((card) => card.children[0].textContent),
    ['0', 'blank-1', 'Unnamed session'],
  );

  sendFromHost({ v: 1, kind: 'topic', topic: 'sessions', data: { sessions: [] } });
  assert.equal(board.children.length, 1);
  assert.equal(board.children[0].textContent, 'No sessions are running.');
});
