import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Page } from 'playwright-core';

declare global {
  interface Window { railLog?: string[]; isRailLogOn?: boolean; railProbeTerm?: unknown; railPointer?: { x: number; y: number }; phoneReorderLog?: string[]; isRemovalRefusalStubbed?: boolean; escapeSeenBy?: string[] }
}

const HOST_REPO_LIST_WITH_CHANGING_AGES = '.first-run-repo-list';
const SETTLE_MS = 500;
const PHONE_LONG_PRESS_HOLD_MS = 700;
const PHONE_DRAG_STEPS = 6;
const PHONE_DRAG_NUDGE_PX = 12;
const FROZEN_MOTION_STYLE = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } .xterm, .session-row-elapsed, #server-health, .health-footer { visibility: hidden !important; }';
const REGISTRY_MODULE_URL = '/session-card/card-registry.ts';
const LIFECYCLE_MODULE_URL = '/session-card/lifecycle.ts';
const FOCUS_MODULE_URL = '/focus-view/focus-view.ts';
const INGEST_MODULE_URL = '/state/ingest.ts';
const SETTINGS_MODULE_URL = '/state/collections/settings.ts';
const SESSION_ACTIONS_MODULE_URL = '/session-actions.ts';
const UPDATE_SETTINGS_MODULE_URL = '/state/actions/update-settings.ts';
const BOARD_STORE_MODULE_URL = '/whiteboard/board-store.ts';
const BOARD_CHIPS_MODULE_URL = '/whiteboard/board-chips.ts';
const SHELL_AGENT_ID = 'shell';

interface FixtureSession {
  id: string;
  name: string;
  state: string;
  path: string;
  agent: string;
  taskTitle?: string;
}

function fixtureSessions(count: number): FixtureSession[] {
  const states = ['RUNNING', 'WAITING', 'COMPLETE', 'DORMANT', 'FAILED', 'IDLE', 'RUNNING', 'DONE', 'RUNNING', 'IDLE', 'RUNNING', 'RUNNING'];
  const projects = ['/repos/alpha', '/repos/beta', '/repos/gamma'];
  return Array.from({ length: count }, (_, index) => ({
    id: `rail-fixture-${String(index).padStart(2, '0')}`,
    name: `fixture ${String(index).padStart(2, '0')}`,
    state: states[index % states.length] ?? 'IDLE',
    path: projects[index % projects.length] ?? '/repos/alpha',
    agent: index === 11 ? SHELL_AGENT_ID : 'claude-code',
    ...(index % 4 === 0 ? { taskTitle: `task of fixture ${index}` } : {}),
  }));
}

interface IngestModule { ingestControlMessage: (message: object) => unknown }

async function seedFixture(page: Page, sessions: readonly FixtureSession[]): Promise<void> {
  await page.evaluate(async ({ rows, ingestUrl }) => {
    const ingest = await import(ingestUrl) as IngestModule;
    const stateSince = Date.now() - 25 * 3_600_000;
    for (const row of rows) {
      ingest.ingestControlMessage({ type: 'session-added', id: row.id, session: row.name, state: row.state, path: row.path, agent: row.agent, agentDrawsAlternateScreen: false, hasTerminal: false, stateSince, taskTitle: row.taskTitle ?? null, taskTitleIsCustom: false, linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false });
    }
  }, { rows: sessions, ingestUrl: INGEST_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS);
  const missingIds = await page.evaluate((ids) => ids.filter((id) => !document.querySelector(`.focus-rail .session-row[data-id="${id}"], .phone-board .session-row[data-id="${id}"]`)), sessions.map(({ id }) => id));
  if (missingIds.length > 0) throw new Error(`fixture rows did not reach the page: ${missingIds.join(', ')}`);
}

export async function removeCards(page: Page, shouldKeepRealSession: boolean, realSessionId: string): Promise<void> {
  await page.evaluate(async ({ keepsReal, realId, ingestUrl, registryUrl }) => {
    const ingest = await import(ingestUrl) as IngestModule;
    const registry = await import(registryUrl) as { sessionUIs: Map<string, unknown> };
    for (const id of [...registry.sessionUIs.keys()]) {
      if (keepsReal && id === realId) continue;
      ingest.ingestControlMessage({ type: 'session-removed', id });
    }
  }, { keepsReal: shouldKeepRealSession, realId: realSessionId, ingestUrl: INGEST_MODULE_URL, registryUrl: REGISTRY_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS);
}

async function railMarkup(page: Page, isPhone: boolean, realSessionId: string): Promise<string[]> {
  return page.evaluate(({ rootSelector, realId }) => {
    const root = document.querySelector(rootSelector);
    const lines: string[] = [];
    const describe = (element: Element, depth: number): void => {
      const attributes = [...element.attributes]
        .filter(({ name }) => !(name === 'data-activity'))
        .map(({ name, value }) => `${name}="${value.replaceAll(realId, 'REAL').replace(/REAL-WORKTREE|[\w./-]*\/glimmervoid-[\w./-]+/g, 'PATH')}"`)
        .sort();
      const ownText = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent?.trim() ?? '').join('');
      lines.push(`${' '.repeat(depth)}${element.tagName.toLowerCase()} ${attributes.join(' ')} ${ownText}`.trimEnd());
      if (element.tagName === 'svg') return;
      for (const child of element.children) describe(child, depth + 1);
    };
    if (root) describe(root, 0);
    return lines;
  }, { rootSelector: isPhone ? '.phone-board' : '#focus-rail', realId: realSessionId });
}

async function focusReading(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const active = document.activeElement;
    const description = active instanceof HTMLElement
      ? (active.dataset.id ?? active.getAttribute('aria-label') ?? (active.className || active.tagName.toLowerCase()))
      : 'none';
    return {
      activeElement: description,
      centered: document.querySelector('.focus-rail .session-row.focused')?.getAttribute('data-id') ?? null,
      tabStops: [...document.querySelectorAll('.focus-rail .session-row[tabindex="0"]')].map((row) => row.getAttribute('data-id') ?? row.getAttribute('data-board-id')),
      armed: [...document.querySelectorAll('.focus-rail .session-row[data-state="CONFIRM_REMOVE"], .focus-rail .session-row-item[data-closing]')].length,
      removeConfirms: [...document.querySelectorAll('.focus-rail .session-row-confirm-reason')].map((reason) => reason.textContent ?? '').filter(Boolean).length,
    };
  });
}

const pillSelector = (id: string): string => `.focus-rail .session-row[data-id="${id}"]`;

async function probeStableMap(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async ({ lifecycleUrl, focusUrl }) => {
    const lifecycle = await import(lifecycleUrl) as { applyState: (id: string, state: string, since: number) => void };
    const focusView = await import(focusUrl) as { refreshFocusRoster: (ids?: ReadonlySet<string>) => void };
    const readRows = (): Element[] => [...document.querySelectorAll('.focus-rail .session-row[data-id]')];
    const before = readRows();
    const beforeHeaders = [...document.querySelectorAll('.focus-rail .session-group-header')];
    const target = 'rail-fixture-00';
    const neighborIds = new Set<string>();
    const otherLog: string[] = [];
    let targetRecords = 0;
    let otherRecords = 0;
    let moves = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'childList' && record.target instanceof Element && record.target.matches('.focus-rail-list, #focus-rail')) moves += 1;
        const item = record.target instanceof Element ? record.target.closest('.session-row-item') : record.target.parentElement?.closest('.session-row-item');
        const id = item?.querySelector('.session-row[data-id]')?.getAttribute('data-id');
        if (!id) continue;
        if (id === target) { targetRecords += 1; continue; }
        otherRecords += 1;
        neighborIds.add(id);
        otherLog.push(`${id} ${record.type} ${record.attributeName ?? ''} ${record.target instanceof Element ? record.target.className : `text in ${record.target.parentElement?.className ?? ''}`} now=${(record.target.textContent ?? '').slice(0, 24)}`);
      }
    });
    observer.observe(document.querySelector('#focus-rail') ?? document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const startedAt = performance.now();
    for (const state of ['COMPLETE', 'RUNNING', 'FAILED', 'IDLE', 'RUNNING']) {
      lifecycle.applyState(target, state, Date.now() - 25 * 3_600_000);
      focusView.refreshFocusRoster(new Set([target]));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    const elapsedMs = Math.round(performance.now() - startedAt);
    observer.disconnect();
    const after = readRows();
    const afterHeaders = [...document.querySelectorAll('.focus-rail .session-group-header')];
    return {
      rowCount: before.length,
      isSameOrderAndNodes: before.length === after.length && before.every((row, index) => row === after[index]),
      areHeadersSameNodes: beforeHeaders.length === afterHeaders.length && beforeHeaders.every((header, index) => header === afterHeaders[index]),
      targetRecordCount: targetRecords,
      otherRecordCount: otherRecords,
      otherPillsChanged: [...neighborIds].sort(),
      otherLog,
      listMoves: moves,
      elapsedMs,
    };
  }, { lifecycleUrl: LIFECYCLE_MODULE_URL, focusUrl: FOCUS_MODULE_URL });
}

async function probeSameXterm(page: Page, realSessionId: string): Promise<Record<string, unknown>> {
  const readTerm = () => page.evaluate(async ({ id, registryUrl }) => {
    const registry = await import(registryUrl) as { sessionUIs: Map<string, { term?: { cols: number; rows: number; buffer: { active: { length: number; cursorX: number; cursorY: number; baseY: number; viewportY: number; getLine: (index: number) => { translateToString: (trim: boolean) => string } | undefined } } } }> };
    const term = registry.sessionUIs.get(id)?.term;
    const store = window;
    const isSame = store.railProbeTerm === undefined || store.railProbeTerm === term;
    store.railProbeTerm = term;
    const buffer = term?.buffer.active;
    const text = Array.from({ length: buffer?.length ?? 0 }, (_, index) => buffer?.getLine(index)?.translateToString(true) ?? '').filter((line) => line.trim() !== '');
    return { isSame, cols: term?.cols ?? null, rows: term?.rows ?? null, baseY: buffer?.baseY ?? null, viewportY: buffer?.viewportY ?? null, isCardConnected: document.querySelector(`.session-card[data-id="${id}"]`)?.isConnected ?? false, textLineCount: text.length, text: text.slice(0, 60), length: buffer?.length ?? null, cursorX: buffer?.cursorX ?? null, cursorY: buffer?.cursorY ?? null, canvases: document.querySelectorAll(`.session-card[data-id="${id}"] canvas`).length };
  }, { id: realSessionId, registryUrl: REGISTRY_MODULE_URL });
  const first = await readTerm();
  await page.locator(pillSelector('rail-fixture-00')).click();
  await page.waitForTimeout(SETTLE_MS);
  await page.locator(pillSelector(realSessionId)).click();
  await page.waitForTimeout(SETTLE_MS);
  const afterOther = await readTerm();
  await page.locator('#tab-settings').click();
  await page.waitForTimeout(SETTLE_MS);
  await page.locator('#tab-focus').click();
  await page.waitForTimeout(SETTLE_MS);
  return { first, afterOther, afterViewSwitch: await readTerm() };
}

async function probeSelection(page: Page): Promise<Record<string, unknown>> {
  const readings: Record<string, unknown> = {};
  const note = async (name: string): Promise<void> => {
    await page.waitForTimeout(SETTLE_MS);
    readings[name] = await focusReading(page);
  };
  await page.locator(pillSelector('rail-fixture-00')).click();
  await note('click');
  await page.locator(pillSelector('rail-fixture-01')).click({ button: 'right' });
  await note('right-click');
  await page.keyboard.press('Escape');
  const slidOff = await page.locator(pillSelector('rail-fixture-02')).boundingBox();
  if (slidOff) {
    await page.mouse.move(slidOff.x + slidOff.width / 2, slidOff.y + slidOff.height / 2);
    await page.mouse.down();
    await page.mouse.move(slidOff.x + slidOff.width + 300, slidOff.y + 10, { steps: 4 });
    await page.mouse.up();
  }
  await note('slid-off press');
  await page.locator(pillSelector('rail-fixture-00')).focus();
  await page.keyboard.press('ArrowDown');
  await note('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await note('ArrowDown then Enter');
  await page.locator(pillSelector('rail-fixture-00')).focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Space');
  await note('ArrowUp then Space');
  await page.locator(pillSelector('rail-fixture-05')).focus();
  await page.keyboard.press('Shift+ArrowDown');
  await note('Shift+ArrowDown does not move');
  const shortcuts = ['Alt+2', 'Alt+ArrowDown', 'Alt+ArrowUp', 'Alt+j', 'Alt+j', 'Alt+Backquote'];
  for (const keys of shortcuts) {
    await page.keyboard.press(keys);
    await note(keys);
  }
  await page.locator(pillSelector('rail-fixture-04')).focus();
  await page.keyboard.press('Delete');
  await note('Delete');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(SETTLE_MS);
  return readings;
}

const ARMED_FIXTURE_ID = 'rail-fixture-04';
const KEPT_CONFIRM = { isArmed: false, isListed: true, isClosing: false, isKeepFocused: false };
const ARMED_CONFIRM = { isArmed: true, isListed: true, isClosing: false, isKeepFocused: true };

async function stubUnsavedWorkRefusal(page: Page, refusedIds: readonly string[]): Promise<void> {
  await page.evaluate((ids) => {
    const holder = window;
    if (holder.isRemovalRefusalStubbed) return;
    holder.isRemovalRefusalStubbed = true;
    const sendToServer = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendOrRefuseRemovalCheck(this: WebSocket, frame: Parameters<WebSocket['send']>[0]) {
      const isRefusedCheck = typeof frame === 'string' && frame.includes('"type":"remove-session"') && frame.includes('"checkOnly":true') && ids.some((id) => frame.includes(`"id":"${id}"`));
      if (!isRefusedCheck) {
        sendToServer.call(this, frame);
        return;
      }
      const { requestId } = JSON.parse(frame) as { requestId: string };
      const refusal = JSON.stringify({ type: 'remove-session-result', requestId, appliedSeq: 0, ok: false, canDiscardWork: true, error: 'Probe: unsaved work' });
      setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: refusal })), 0);
    };
  }, refusedIds);
}

async function confirmReading(page: Page, armedId: string): Promise<{ isArmed: boolean; isListed: boolean; isClosing: boolean; isKeepFocused: boolean }> {
  return page.evaluate((id) => {
    const row = document.querySelector(`.focus-rail .session-row[data-id="${id}"]`);
    return {
      isArmed: row?.getAttribute('data-state') === 'CONFIRM_REMOVE',
      isListed: row !== null,
      isClosing: row?.closest('.session-row-item')?.hasAttribute('data-closing') ?? false,
      isKeepFocused: document.activeElement?.getAttribute('data-action') === 'keep-session' && row?.closest('.session-row-item')?.contains(document.activeElement) === true,
    };
  }, armedId);
}

async function armRemovalConfirmByKey(page: Page, armedId: string): Promise<void> {
  await page.locator(pillSelector(armedId)).focus();
  await page.keyboard.press('Delete');
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await confirmReading(page, armedId), ARMED_CONFIRM, 'Delete arms the removal confirm with Keep focused');
}

async function armRemovalConfirmInPlace(page: Page, armedId: string, label: string): Promise<void> {
  await page.evaluate(async ({ id, actionsUrl }) => {
    const actions = await import(actionsUrl) as { requestSessionRemoval: (sessionId: string) => void };
    actions.requestSessionRemoval(id);
  }, { id: armedId, actionsUrl: SESSION_ACTIONS_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await confirmReading(page, armedId), ARMED_CONFIRM, `arming shows the removal confirm with Keep focused (${label})`);
}

async function pressCenterOf(page: Page, selector: string): Promise<void> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`nothing to press at ${selector}`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(SETTLE_MS);
}

async function layoutReading(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => ({
    view: document.querySelector('[role="tab"][aria-selected="true"]')?.id ?? null,
    panes: [...document.querySelectorAll<HTMLElement>('#focus-center .pane-group')].map((pane) => `${pane.dataset.pane} ${pane.hidden}`),
    viewedBoards: [...document.querySelectorAll('.focus-rail .session-row[data-board-id]')].map((row) => row.closest('.session-row-item')?.getAttribute('data-viewed') ?? null),
  }));
}

async function probeRemovalConfirm(page: Page, realSessionId: string, connectBoard: () => Promise<void>): Promise<Record<string, unknown>> {
  await stubUnsavedWorkRefusal(page, [ARMED_FIXTURE_ID, realSessionId]);
  const readings: Record<string, unknown> = {};

  await armRemovalConfirmByKey(page, ARMED_FIXTURE_ID);
  readings.confirmBoxes = await page.evaluate((id) => {
    const item = document.querySelector(`.focus-rail .session-row[data-id="${id}"]`)?.closest('.session-row-item');
    return [...item?.querySelectorAll<HTMLElement>('.session-row-confirm, .session-row-confirm *') ?? []].map((part) => {
      const box = part.getBoundingClientRect();
      return `${part.className || part.tagName} ${part.getAttribute('role') ?? ''} ${box.x} ${box.y} ${box.width} ${box.height}`;
    });
  }, ARMED_FIXTURE_ID);
  const beforeEscape = { focus: await focusReading(page), layout: await layoutReading(page) };
  await page.evaluate(() => {
    const holder = window;
    holder.escapeSeenBy = [];
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') holder.escapeSeenBy?.push('document'); });
    window.addEventListener('keydown', (event) => { if (event.key === 'Escape') holder.escapeSeenBy?.push('window'); });
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(SETTLE_MS);
  const afterEscape = { focus: await focusReading(page), layout: await layoutReading(page) };
  readings.escape = { beforeEscape, afterEscape, confirm: await confirmReading(page, ARMED_FIXTURE_ID) };
  assert.deepEqual(await confirmReading(page, ARMED_FIXTURE_ID), KEPT_CONFIRM, 'Escape keeps the armed session');
  assert.deepEqual(await page.evaluate(() => window.escapeSeenBy ?? []), [], 'no document or window keydown listener after the row sees the Escape that keeps the session');
  assert.deepEqual({ centered: afterEscape.focus.centered, tabStops: afterEscape.focus.tabStops, layout: afterEscape.layout }, { centered: beforeEscape.focus.centered, tabStops: beforeEscape.focus.tabStops, layout: beforeEscape.layout }, 'Escape on the armed confirm changes no rail selection, view or pane');

  for (const confirmText of ['.session-row-confirm-name', '.session-row-confirm-reason']) {
    await armRemovalConfirmByKey(page, ARMED_FIXTURE_ID);
    await pressCenterOf(page, `.focus-rail .session-row-item:has(> .session-row[data-id="${ARMED_FIXTURE_ID}"]) ${confirmText}`);
    const afterTextPress = await confirmReading(page, ARMED_FIXTURE_ID);
    readings[`press ${confirmText}`] = afterTextPress;
    assert.deepEqual({ isArmed: afterTextPress.isArmed, isListed: afterTextPress.isListed, isClosing: afterTextPress.isClosing }, { isArmed: true, isListed: true, isClosing: false }, `a press on the confirm's own ${confirmText} text leaves the removal confirm armed`);
    await page.locator(`.focus-rail .session-row-item:has(> .session-row[data-id="${ARMED_FIXTURE_ID}"]) .session-row-confirm button`, { hasText: 'Keep' }).click();
    await page.waitForTimeout(SETTLE_MS);
    assert.deepEqual(await confirmReading(page, ARMED_FIXTURE_ID), KEPT_CONFIRM, 'Keep after a press on the confirm text keeps the session');
  }

  const unhiddenTerminal = await page.addStyleTag({ content: '.xterm { visibility: visible !important; }' });
  await armRemovalConfirmInPlace(page, realSessionId, 'terminal press');
  await pressCenterOf(page, `.session-card[data-id="${realSessionId}"] .xterm-screen`);
  readings.terminalPress = await confirmReading(page, realSessionId);
  assert.deepEqual(readings.terminalPress, KEPT_CONFIRM, 'a press on the terminal keeps the armed session');
  await unhiddenTerminal.evaluate((style) => { if (style instanceof Element) style.remove(); });

  await connectBoard();
  await page.waitForTimeout(SETTLE_MS * 2);
  await armRemovalConfirmInPlace(page, realSessionId, 'board canvas press');
  await page.locator('#focus-center .pane-group[data-pane="board"] canvas').first().waitFor();
  await pressCenterOf(page, '#focus-center .pane-group[data-pane="board"] canvas');
  readings.boardCanvasPress = await confirmReading(page, realSessionId);
  assert.deepEqual(readings.boardCanvasPress, KEPT_CONFIRM, 'a press on the board canvas keeps the armed session');

  await armRemovalConfirmInPlace(page, realSessionId, 'window blur');
  const blurred = await page.evaluate(() => {
    const keep = document.activeElement;
    const pageFocus = Object.getOwnPropertyDescriptor(Document.prototype, 'hasFocus');
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    keep?.dispatchEvent(new FocusEvent('blur', { relatedTarget: null }));
    keep?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    const hasFocus = document.hasFocus();
    Reflect.deleteProperty(document, 'hasFocus');
    return { hasFocus, isNativeRestored: pageFocus !== undefined && document.hasFocus === pageFocus.value };
  });
  await page.waitForTimeout(SETTLE_MS);
  readings.windowBlur = { ...blurred, confirm: await confirmReading(page, realSessionId) };
  assert.deepEqual({ isArmed: (await confirmReading(page, realSessionId)).isArmed, hasFocus: blurred.hasFocus, isNativeRestored: blurred.isNativeRestored }, { isArmed: true, hasFocus: false, isNativeRestored: true }, 'switching away from the window keeps the removal confirm armed');
  await page.locator(`.focus-rail .session-row-item:has(> .session-row[data-id="${realSessionId}"]) [data-action="keep-session"]`).click();
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await confirmReading(page, realSessionId), KEPT_CONFIRM, 'Keep after returning to the window keeps the session');

  const alphaLabel = page.locator('.focus-rail .session-group-header').filter({ hasText: 'alpha' }).first().locator('.session-group-label');
  await armRemovalConfirmInPlace(page, realSessionId, 'fold header press');
  await alphaLabel.click();
  await page.waitForTimeout(SETTLE_MS);
  readings.foldHeaderPress = await confirmReading(page, realSessionId);
  await alphaLabel.click();
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(readings.foldHeaderPress, KEPT_CONFIRM, 'a press on a rail fold header keeps the armed session');
  return readings;
}

async function startRailLog(page: Page): Promise<void> {
  await page.evaluate(() => {
    const holder = window;
    holder.railLog = [];
    if (holder.isRailLogOn) return;
    holder.isRailLogOn = true;
    const nameOf = (node: unknown) => node instanceof Element ? (node.closest('.session-row-item')?.querySelector('.session-row')?.getAttribute('data-id') ?? node.className) : String(node);
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) holder.railLog?.push(`removed ${nameOf(node)}`);
        for (const node of record.addedNodes) holder.railLog?.push(`added ${nameOf(node)}`);
      }
    }).observe(document.querySelector('#focus-rail') as Element, { childList: true, subtree: true });
    for (const type of ['focusin', 'focusout', 'dragstart', 'dragover', 'dragleave', 'drop', 'dragend']) {
      document.addEventListener(type, (event) => {
        const line = `${type} ${nameOf(event.target)} prevented=${event.defaultPrevented}`;
        if (holder.railLog?.at(-1) !== line) holder.railLog?.push(line);
      });
    }
  });
}

async function readRailLog(page: Page): Promise<string[]> {
  return page.evaluate(() => window.railLog?.slice(0, 60) ?? []);
}

async function probeTouch(page: Page): Promise<Record<string, unknown>> {
  const client = await page.context().newCDPSession(page);
  const touch = async (points: readonly { x: number; y: number }[]): Promise<void> => {
    const [first, ...rest] = points;
    if (!first) return;
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
    for (const point of rest) await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(SETTLE_MS);
  };
  const centerOf = async (id: string): Promise<{ x: number; y: number }> => {
    const box = await page.locator(pillSelector(id)).boundingBox();
    return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
  };
  await startRailLog(page);
  await touch([await centerOf('rail-fixture-03')]);
  const tap = { ...await focusReading(page), log: await readRailLog(page) };
  const start = await centerOf('rail-fixture-06');
  await touch([start, { x: start.x + 120, y: start.y }, { x: start.x + 600, y: start.y }]);
  const slidOffTouch = await focusReading(page);
  await client.detach();
  return { tap, slidOffTouch };
}

async function shownPhoneScreen(page: Page): Promise<string | null> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.phone-screen')].find((screen) => !screen.hidden)?.dataset.screen ?? null);
}

async function returnToPhoneBoard(page: Page): Promise<void> {
  if (await shownPhoneScreen(page) === 'board') return;
  await page.locator('.phone-nav > .phone-nav-item[data-screen="board"]').click();
  await page.waitForTimeout(SETTLE_MS);
}

async function probePhoneReorder(page: Page, framesSent: readonly string[], shownSessionId: string): Promise<Record<string, unknown>> {
  const client = await page.context().newCDPSession(page);
  const rowSelector = (id: string) => `.phone-board .session-row[data-id="${id}"]`;
  const centerOf = async (id: string): Promise<{ x: number; y: number }> => {
    const box = await page.locator(rowSelector(id)).boundingBox();
    return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
  };
  const touchAt = async (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number; y: number }): Promise<void> => {
    await client.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  };
  const listScrollTop = () => page.evaluate(() => document.querySelector('.phone-board-list')?.scrollTop ?? -1);
  await page.evaluate(() => {
    window.phoneReorderLog = [];
    for (const type of ['pointercancel', 'pointerup']) window.addEventListener(type, () => window.phoneReorderLog?.push(type), true);
  });

  await touchAt('touchStart', await centerOf(shownSessionId));
  await touchAt('touchEnd');
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterTap = await shownPhoneScreen(page);
  assert.equal(screenAfterTap, 'terminal', 'a tap on a phone Board row opens its session');
  await returnToPhoneBoard(page);

  await touchAt('touchStart', await centerOf('rail-fixture-00'));
  await page.waitForTimeout(PHONE_LONG_PRESS_HOLD_MS);
  await touchAt('touchEnd');
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterLongPress = await shownPhoneScreen(page);
  assert.equal(screenAfterLongPress, 'board', 'a long press on a phone Board row does not open its session');

  const framesBeforeDrag = framesSent.length;
  const scrollBeforeDrag = await listScrollTop();
  await page.evaluate(() => { window.phoneReorderLog = []; });
  const from = await centerOf('rail-fixture-09');
  const past = await centerOf('rail-fixture-00');
  await touchAt('touchStart', from);
  await page.waitForTimeout(PHONE_LONG_PRESS_HOLD_MS);
  for (let step = 1; step <= PHONE_DRAG_STEPS; step += 1) {
    await touchAt('touchMove', { x: from.x, y: from.y + ((past.y - PHONE_DRAG_NUDGE_PX - from.y) * step) / PHONE_DRAG_STEPS });
  }
  const midDrag = await page.evaluate((selector) => {
    const row = document.querySelector(selector);
    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    row?.dispatchEvent(contextMenu);
    return {
      isReordering: row?.closest('.session-row-item')?.hasAttribute('data-reordering') ?? false,
      isContextMenuSuppressed: contextMenu.defaultPrevented,
      dropTargets: document.querySelectorAll('.phone-board .session-row-item[data-drop-target]').length,
      pointerEvents: [...(window.phoneReorderLog ?? [])],
    };
  }, rowSelector('rail-fixture-09'));
  const scrollMidDrag = await listScrollTop();
  await touchAt('touchEnd');
  await page.waitForTimeout(SETTLE_MS);
  const orderFrames = framesSent.slice(framesBeforeDrag).filter((frame) => frame.startsWith('{"settings":{"sessionOrder":'));
  const screenAfterDrag = await shownPhoneScreen(page);
  assert.equal(midDrag.isReordering, true, 'a touch long press then move starts a phone Board drag');
  assert.equal(midDrag.isContextMenuSuppressed, true, 'a context menu is suppressed during a phone Board drag');
  assert.deepEqual({ scrollMidDrag, pointerEvents: midDrag.pointerEvents }, { scrollMidDrag: scrollBeforeDrag, pointerEvents: [] }, 'the phone Board list does not pan mid-drag and no pointercancel ends the drag');
  assert.equal(orderFrames.length, 1, 'releasing a phone Board drag sends the new session order');
  assert.equal(screenAfterDrag, 'board', 'releasing a touch drag leaves the phone Board shown');
  await page.locator(rowSelector(shownSessionId)).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterEnter = await shownPhoneScreen(page);
  await returnToPhoneBoard(page);
  assert.equal(screenAfterEnter, 'terminal', 'Enter on a phone Board row opens its session after a touch drag');

  const own = await centerOf('rail-fixture-06');
  await page.mouse.move(own.x, own.y);
  await page.mouse.down();
  await page.waitForTimeout(PHONE_LONG_PRESS_HOLD_MS);
  await page.mouse.move(own.x, own.y + PHONE_DRAG_NUDGE_PX, { steps: 3 });
  await page.mouse.move(own.x, own.y, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterMouseRelease = await shownPhoneScreen(page);
  await returnToPhoneBoard(page);
  await client.detach();
  assert.equal(screenAfterMouseRelease, 'board', 'releasing a mouse drag on its own row does not open the session');
  return { screenAfterTap, screenAfterLongPress, midDrag, scrollBeforeDrag, scrollMidDrag, orderFrameCount: orderFrames.length, screenAfterDrag, screenAfterEnter, screenAfterMouseRelease };
}

async function releaseMouseThatPlaywrightDragLeavesPressed(page: Page, at: { x: number; y: number }): Promise<void> {
  const client = await page.context().newCDPSession(page);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
  await client.detach();
}

async function clearNotices(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#notice-stack > :not([hidden])')].flatMap((notice) => {
    if (!notice.textContent?.includes('That session no longer exists')) return [];
    const text = notice.textContent;
    notice.querySelector<HTMLButtonElement>('.notice-dismiss')?.click();
    return [text];
  }));
}

async function probeReorder(page: Page): Promise<Record<string, unknown>> {
  const order = (): Promise<string[]> => page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id') ?? ''));
  const before = await order();
  await page.evaluate(() => {
    for (const row of document.querySelectorAll('.focus-rail .session-row[data-id]')) Object.assign(row, { railProbeId: row.getAttribute('data-id') });
  });
  await page.evaluate(() => {
    const store = window;
    for (const type of ['mousemove', 'dragover', 'drop', 'dragend']) document.addEventListener(type, (event) => { if (event instanceof MouseEvent && event.clientX + event.clientY > 0) store.railPointer = { x: event.clientX, y: event.clientY }; }, true);
  });
  const dropTarget = await page.locator(pillSelector('rail-fixture-00')).boundingBox();
  await page.locator(pillSelector('rail-fixture-06')).dragTo(page.locator(pillSelector('rail-fixture-00')), { targetPosition: { x: 20, y: 2 } });
  await releaseMouseThatPlaywrightDragLeavesPressed(page, { x: (dropTarget?.x ?? 0) + 20, y: (dropTarget?.y ?? 0) + 2 });
  await page.waitForTimeout(SETTLE_MS);
  const afterDrag = await order();
  const hoverReading = () => page.evaluate(() => {
    const nameOf = (element: Element | null | undefined) => element?.closest('.session-row-item')?.querySelector('.session-row')?.getAttribute('data-id') ?? element?.className ?? null;
    const pointer = window.railPointer;
    return {
      active: [...document.querySelectorAll('.focus-rail .session-row:active')].map(nameOf),
      hovered: [...document.querySelectorAll('.focus-rail .session-row-item:hover')].map(nameOf),
      tinted: [...document.querySelectorAll('.focus-rail .session-row-item')].filter((item) => getComputedStyle(item).backgroundColor !== 'rgba(0, 0, 0, 0)').map((item) => `${nameOf(item)} ${getComputedStyle(item).backgroundColor}`),
      pointer,
      underPointer: pointer ? nameOf(document.elementFromPoint(pointer.x, pointer.y)) : null,
      boxes: ['rail-fixture-06', 'rail-fixture-00'].map((id) => { const box = document.querySelector(`.focus-rail .session-row[data-id="${id}"]`)?.closest('.session-row-item')?.getBoundingClientRect(); return `${id} ${Math.round(box?.top ?? 0)}-${Math.round(box?.bottom ?? 0)}`; }),
    };
  });
  const DROP_OFFSET = { x: 20, y: 2 };
  const hover: Record<string, unknown> = { afterDrop: await hoverReading() };
  const dropBox = await page.locator(pillSelector('rail-fixture-06')).boundingBox();
  const areNodesKept = await page.evaluate(() => [...document.querySelectorAll('.focus-rail .session-row[data-id]')].every((row) => Reflect.get(row, 'railProbeId') === row.getAttribute('data-id')));
  const focusThenReorder = async (focusedId: string, movedOrder: string[]): Promise<unknown> => {
    await page.locator(pillSelector(focusedId)).focus();
    await startRailLog(page);
    await page.evaluate(async ({ nextOrder, settingsUrl }) => {
      const settings = await import(settingsUrl) as { patchSettingsPayload: (patch: Record<string, unknown>) => void };
      settings.patchSettingsPayload({ sessionOrder: nextOrder });
    }, { nextOrder: movedOrder, settingsUrl: SETTINGS_MODULE_URL });
    await page.waitForTimeout(SETTLE_MS);
    return { ...await focusReading(page), order: await order(), log: await readRailLog(page) };
  };
  const groupAlpha = afterDrag.filter((id) => Number(id.slice(-2)) % 3 === 0 && id.startsWith('rail-fixture'));
  const others = afterDrag.filter((id) => !groupAlpha.includes(id));
  const [firstId = '', secondId = '', ...rest] = groupAlpha;
  const focusedRowStays = await focusThenReorder(firstId, [firstId, ...rest, secondId, ...others]);
  hover.heldAfterStays = await hoverReading();
  const focusedRowMovesDown = await focusThenReorder(firstId, [secondId, ...rest, firstId, ...others]);
  hover.heldAfterMovesDown = await hoverReading();
  const focusedRowMovesUp = await focusThenReorder(firstId, [firstId, secondId, ...rest, ...others]);
  hover.heldAfterMovesUp = await hoverReading();
  await page.waitForTimeout(1500);
  hover.heldLater = await hoverReading();
  for (const [name, y] of [['afterSmallMove', 4], ['afterLeavingRail', -1]] as const) {
    if (name === 'afterLeavingRail') await page.mouse.move(700, 400);
    if (name === 'afterSmallMove' && dropBox) await page.mouse.move(dropBox.x + DROP_OFFSET.x + 2, dropBox.y + y);
    await page.waitForTimeout(SETTLE_MS);
    hover[name] = await hoverReading();
  }
  return { before, afterDrag, areNodesKept, hover, focusedRowStays, focusedRowMovesDown, focusedRowMovesUp };
}

async function probeFold(page: Page, shot: (name: string) => Promise<void>): Promise<Record<string, unknown>> {
  const headers = page.locator('.focus-rail .session-group-header');
  const alpha = headers.filter({ hasText: 'alpha' }).first();
  const read = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.focus-rail .session-group-header')].map((header) => `${header.dataset.label} ${header.dataset.folded} ${header.dataset.waiting} ${header.querySelector('[data-action="fold-group"]')?.getAttribute('aria-expanded')}`));
  await alpha.locator('.session-group-label').click();
  await page.waitForTimeout(SETTLE_MS);
  const byLabel = await read();
  await shot('folded');
  await alpha.locator('[data-action="fold-group"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  const byKey = { groups: await read(), focus: (await focusReading(page)).activeElement };
  await alpha.locator('[data-action="fold-group"]').click();
  await page.waitForTimeout(SETTLE_MS);
  const byButton = await read();
  await alpha.locator('.session-group-count').click();
  await page.waitForTimeout(SETTLE_MS);
  const details = page.locator('.focus-rail details.rail-status-key');
  await details.locator('summary').click();
  await page.waitForTimeout(SETTLE_MS);
  await shot('status-key-open');
  const isStatusKeyOpen = await details.evaluate((element) => element instanceof HTMLDetailsElement && element.open);
  await details.locator('summary').click();
  await page.waitForTimeout(SETTLE_MS);
  return { byLabel, byKey, byButton, byCount: await read(), isStatusKeyOpen };
}

async function probeMidDrag(page: Page, shot: (name: string) => Promise<void>): Promise<unknown> {
  await page.locator('#focus-rail').evaluate((rail) => { rail.scrollTop = 0; });
  const source = await page.locator(pillSelector('rail-fixture-06')).boundingBox();
  const target = await page.locator(pillSelector('rail-fixture-00')).boundingBox();
  if (!source || !target) return 'no boxes';
  await startRailLog(page);
  await page.mouse.move(source.x + 60, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + 60, target.y + target.height - 4, { steps: 6 });
  await page.mouse.move(target.x + 60, target.y + 4, { steps: 3 });
  await page.waitForTimeout(SETTLE_MS);
  await page.mouse.move(target.x + 64, target.y + 4, { steps: 4 });
  await page.waitForTimeout(SETTLE_MS);
  const marked = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.session-row-item[data-drop-target], .session-row-item[data-split-drop]')].map((item) => `${item.querySelector('.session-row')?.getAttribute('data-id')} ${item.dataset.dropTarget ?? ''} ${item.hasAttribute('data-split-drop')}`));
  await shot('mid-drag');
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await page.waitForTimeout(SETTLE_MS);
  const markedAfter = await page.locator('.session-row-item[data-drop-target], .session-row-item[data-split-drop]').count();
  return { marked, markedAfter, log: await readRailLog(page) };
}

async function listMarkupFaults(page: Page, isPhone: boolean): Promise<string[]> {
  return page.evaluate((rootSelector) => {
    const root = document.querySelector(rootSelector);
    if (!root) return [`no ${rootSelector}`];
    const nameOf = (element: Element) => element.querySelector('.session-row')?.getAttribute('data-id') ?? element.className;
    const phoneRows = [...root.querySelectorAll('.phone-board-group-rows .session-row-item')];
    const emptyFaults = rootSelector === '.phone-board' && phoneRows.length === 0 ? ['no phone Board rows'] : [];
    const rowFaults = phoneRows.flatMap((item) => {
      const list = item.parentElement;
      if (item.tagName !== 'LI' || list?.tagName !== 'UL') return [`${nameOf(item)} is ${item.tagName} in ${list?.tagName}`];
      const offset = Math.round(item.getBoundingClientRect().left - list.getBoundingClientRect().left);
      return offset === 0 ? [] : [`${nameOf(item)} starts ${offset}px in from its list`];
    });
    const listboxFaults = [...root.querySelectorAll('[role="listbox"] li')].map((item) => `${nameOf(item)} is an li in a listbox`);
    const phoneFaults = [...root.querySelectorAll('.phone-board-group-rows')].flatMap((list) => [list, ...list.children])
      .filter((element) => element.hasAttribute('role'))
      .map((element) => `${nameOf(element)} on the phone Board has role ${element.getAttribute('role')}`);
    return [...emptyFaults, ...rowFaults, ...listboxFaults, ...phoneFaults];
  }, isPhone ? '.phone-board' : '#focus-rail');
}

async function connectedBoardIdsOf(page: Page, sessionId: string): Promise<string[]> {
  return page.evaluate(async ({ id, storeUrl }) => {
    const store = await import(storeUrl) as { boardsConnectedTo: (sessionId: string) => readonly { id: string }[] };
    return store.boardsConnectedTo(id).map((board) => board.id);
  }, { id: sessionId, storeUrl: BOARD_STORE_MODULE_URL });
}

async function probeMinimizeBoard(page: Page, realSessionId: string, shot: (name: string) => Promise<void>): Promise<Record<string, unknown>> {
  await page.locator(pillSelector(realSessionId)).click();
  const minimize = page.locator('.pane-group[data-pane="board"] [data-action="minimize-session-board"]');
  await minimize.waitFor();
  const boardIdsBefore = await connectedBoardIdsOf(page, realSessionId);
  await minimize.click();
  await page.waitForTimeout(SETTLE_MS);
  await shot('board-minimized');
  const isSplitAfterMinimize = await page.locator(`${pillSelector(realSessionId)}[data-split]`).count() > 0;
  const boardIdsAfterMinimize = await connectedBoardIdsOf(page, realSessionId);
  assert.equal(isSplitAfterMinimize, false, 'Minimize closes the board pane beside the session');
  assert.deepEqual(boardIdsAfterMinimize, boardIdsBefore, 'Minimize keeps the board connected to the session');
  await page.evaluate(async ({ id, boardId, chipsUrl }) => {
    const chips = await import(chipsUrl) as { openBoardForSession: (boardId: string, sessionId: string) => void };
    chips.openBoardForSession(boardId, id);
  }, { id: realSessionId, boardId: boardIdsBefore[0] ?? '', chipsUrl: BOARD_CHIPS_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS * 2);
  const isSplitAfterReopen = await page.locator(`${pillSelector(realSessionId)}[data-split]`).count() > 0;
  assert.equal(isSplitAfterReopen, true, 'opening the board from the session row puts the pane back beside the session');
  return { boardIdsBefore, isSplitAfterMinimize, boardIdsAfterMinimize, isSplitAfterReopen };
}

async function readBoardsOffSessions(page: Page): Promise<string[]> {
  return page.evaluate(async (settingsUrl) => {
    const settings = await import(settingsUrl) as { settingsPayloadSnapshot: () => { boardsOffSessions?: string[] } };
    return settings.settingsPayloadSnapshot().boardsOffSessions ?? [];
  }, SETTINGS_MODULE_URL);
}

async function connectSessionToBoardTitled(page: Page, sessionId: string, title: string): Promise<void> {
  await page.evaluate(async ({ id, boardTitle, storeUrl }) => {
    const store = await import(storeUrl) as { boardSummariesOf: () => readonly { id: string; title: string }[]; connectSessionToBoard: (boardId: string, sessionId: string) => Promise<unknown> };
    const board = store.boardSummariesOf().find((summary) => summary.title === boardTitle);
    if (board) await store.connectSessionToBoard(board.id, id);
  }, { id: sessionId, boardTitle: title, storeUrl: BOARD_STORE_MODULE_URL });
}

const BOARDS_OFF_LATER_BOARD_TITLE = 'Board connected while boards are off';

async function probeTurnOffBoards(page: Page, realSessionId: string, createBoard: (title: string) => Promise<void>, shot: (name: string) => Promise<void>): Promise<Record<string, unknown>> {
  await page.locator(pillSelector(realSessionId)).click();
  const turnOff = page.locator('.pane-group[data-pane="board"] [data-action="turn-off-session-boards"]');
  await turnOff.waitFor();
  const boardIdsBefore = await connectedBoardIdsOf(page, realSessionId);
  await turnOff.click();
  await page.waitForTimeout(SETTLE_MS);
  const boardsOffAfterTurnOff = await readBoardsOffSessions(page);
  assert.equal(await page.locator(`${pillSelector(realSessionId)}[data-split]`).count(), 0, 'Turn off boards closes the board pane beside the session');
  assert.deepEqual(await connectedBoardIdsOf(page, realSessionId), boardIdsBefore, 'Turn off boards keeps the board connected to the session');
  assert.ok(boardsOffAfterTurnOff.includes(realSessionId), 'Turn off boards saves the session in boardsOffSessions');
  await createBoard(BOARDS_OFF_LATER_BOARD_TITLE);
  await connectSessionToBoardTitled(page, realSessionId, BOARDS_OFF_LATER_BOARD_TITLE);
  await page.waitForTimeout(SETTLE_MS * 2);
  await shot('boards-off');
  const connectedWhileOff = await connectedBoardIdsOf(page, realSessionId);
  assert.equal(connectedWhileOff.length, boardIdsBefore.length + 1, 'the agent can still connect a new board while boards are off');
  assert.equal(await page.locator(`${pillSelector(realSessionId)}[data-split]`).count(), 0, 'a board connected while boards are off does not open beside the session');
  await page.evaluate(async ({ id, boardId, chipsUrl }) => {
    const chips = await import(chipsUrl) as { openBoardForSession: (boardId: string, sessionId: string) => void };
    chips.openBoardForSession(boardId, id);
  }, { id: realSessionId, boardId: boardIdsBefore[0] ?? '', chipsUrl: BOARD_CHIPS_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS * 2);
  const boardsOffAfterReopen = await readBoardsOffSessions(page);
  assert.equal(await page.locator(`${pillSelector(realSessionId)}[data-split]`).count() > 0, true, 'opening the board from the session row puts the pane back');
  assert.equal(boardsOffAfterReopen.includes(realSessionId), false, 'opening the board from the session row turns boards back on');
  return { boardIdsBefore, boardsOffAfterTurnOff, connectedWhileOff, boardsOffAfterReopen };
}

async function probeUnsplitSlot(page: Page, realSessionId: string, shot: (name: string) => Promise<void>): Promise<unknown> {
  await page.locator(pillSelector(realSessionId)).click();
  const header = page.locator('.pane-group[data-pane="board"] > .pane-header');
  await header.waitFor();
  await page.waitForTimeout(SETTLE_MS * 2);
  await shot('split');
  await page.locator(pillSelector(realSessionId)).evaluate((row) => row.scrollIntoView({ block: 'center' }));
  const from = await header.boundingBox();
  const rail = await page.locator(pillSelector(realSessionId)).boundingBox();
  if (!from || !rail) return 'no boxes';
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 30, from.y + 30, { steps: 4 });
  await page.mouse.move(rail.x + 40, rail.y + rail.height + 10, { steps: 8 });
  await page.waitForTimeout(SETTLE_MS);
  await page.mouse.move(rail.x + 60, rail.y + rail.height + 16, { steps: 4 });
  await page.waitForTimeout(SETTLE_MS);
  const slot = await page.evaluate(() => {
    const element = document.querySelector('.rail-unsplit-slot');
    return element ? { text: element.textContent, isOver: element.hasAttribute('data-over'), after: element.previousElementSibling?.querySelector('.session-row')?.hasAttribute('data-split') ?? null, parent: element.parentElement?.className } : null;
  });
  assert.deepEqual(await listMarkupFaults(page, false), [], 'with the unsplit slot shown, the rail listbox holds no li');
  await shot('unsplit-slot');
  await page.mouse.up();
  await page.waitForTimeout(SETTLE_MS);
  await shot('unsplit');
  assert.equal(await page.locator(`${pillSelector(realSessionId)}[data-split]`).count(), 0, 'a board pane dropped on the rail unsplits the session');
  return { slot, slotsAfter: await page.locator('.rail-unsplit-slot').count(), isSplitAfter: await page.locator(`${pillSelector(realSessionId)}[data-split]`).count() };
}

export interface RailParityOptions {
  page: Page;
  sessionId: string;
  isPhone: boolean;
  shotPrefix: string;
  connectBoard: () => Promise<void>;
  createBoard: (title: string) => Promise<void>;
}

const PHONE_SHELL_FIXTURE_ID = 'rail-fixture-11';
const STANDALONE_BOARD_TITLE = 'Phone list board';

async function saveShellSplits(page: Page, splitShells: { sessionId: string; shellId: string }[]): Promise<void> {
  await page.evaluate(async ({ pairs, updateUrl }) => {
    const update = await import(updateUrl) as { default: (input: { settings: { splitShells: typeof pairs } }) => Promise<unknown> };
    await update.default({ settings: { splitShells: pairs } });
  }, { pairs: splitShells, updateUrl: UPDATE_SETTINGS_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS);
}

async function phoneListReading(page: Page, realSessionId: string) {
  return page.evaluate(({ realId, shellId, boardTitle }) => {
    const list = document.querySelector('.phone-board');
    const realRow = list?.querySelector(`.session-row[data-id="${realId}"]`);
    return {
      isShellOwnRow: !!list?.querySelector(`.session-row[data-id="${shellId}"]`),
      shellMemberId: realRow?.querySelector<HTMLElement>('[data-member="shell"]')?.dataset.memberId ?? null,
      boardMemberId: realRow?.querySelector<HTMLElement>('[data-member="board"]')?.dataset.memberId ?? null,
      standaloneBoardId: [...(list?.querySelectorAll<HTMLElement>('.session-row[data-board-id]') ?? [])].find((row) => row.textContent?.includes(boardTitle))?.dataset.boardId ?? null,
    };
  }, { realId: realSessionId, shellId: PHONE_SHELL_FIXTURE_ID, boardTitle: STANDALONE_BOARD_TITLE });
}

async function probePhoneMatchesRail(page: Page, realSessionId: string, connectBoard: () => Promise<void>, createBoard: (title: string) => Promise<void>, shot: (name: string) => Promise<void>): Promise<Record<string, unknown>> {
  await connectBoard();
  await createBoard(STANDALONE_BOARD_TITLE);
  await saveShellSplits(page, [{ sessionId: realSessionId, shellId: PHONE_SHELL_FIXTURE_ID }]);
  await returnToPhoneBoard(page);
  const listed = await phoneListReading(page, realSessionId);
  assert.equal(listed.isShellOwnRow, false, 'a shell attached beside a session folds into that session row on the phone, as on desktop');
  assert.equal(listed.shellMemberId, PHONE_SHELL_FIXTURE_ID, 'the attached shell shows as a member of its session row on the phone');
  assert.ok(listed.boardMemberId, 'the board a session connected to shows as a member of its session row on the phone');
  assert.ok(listed.standaloneBoardId, 'a board beside no session shows as its own row on the phone');
  await shot('phone-matches-rail');
  await page.locator(`.phone-board .session-row[data-board-id="${listed.standaloneBoardId}"]`).click();
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterBoardTap = await shownPhoneScreen(page);
  assert.equal(screenAfterBoardTap, 'boards', 'tapping a board row on the phone opens that board');
  await returnToPhoneBoard(page);
  await page.locator(`.phone-board .session-row[data-id="${realSessionId}"] [data-member="shell"]`).click();
  await page.waitForTimeout(SETTLE_MS);
  const screenAfterShellTap = await shownPhoneScreen(page);
  assert.equal(screenAfterShellTap, 'terminal', 'tapping the attached shell on the phone opens it in Terminal');
  await saveShellSplits(page, []);
  await returnToPhoneBoard(page);
  return { listed, screenAfterBoardTap, screenAfterShellTap };
}

export async function writeRailParity({ page, sessionId, isPhone, shotPrefix, connectBoard, createBoard }: RailParityOptions): Promise<string> {
  const hasMoveBefore = await removeMoveBeforeWhenAsked(page);
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  await page.addStyleTag({ content: FROZEN_MOTION_STYLE });
  const markup: Record<string, string[]> = {};
  const focusAtShot: Record<string, string> = {};
  const noticesCleared: Record<string, string[]> = {};
  const fixtureRequests: string[] = [];
  const frames = await page.context().newCDPSession(page);
  await frames.send('Network.enable');
  frames.on('Network.webSocketFrameSent', ({ response }) => { if (response.payloadData.includes('rail-fixture-')) fixtureRequests.push(response.payloadData.slice(0, 200)); });
  const shot = async (name: string): Promise<void> => {
    noticesCleared[name] = await clearNotices(page);
    await page.screenshot({ path: `${shotPrefix}--${name}.png`, mask: [page.locator(HOST_REPO_LIST_WITH_CHANGING_AGES)] });
    markup[name] = await railMarkup(page, isPhone, sessionId);
    focusAtShot[name] = `${(await focusReading(page)).activeElement ?? ''} within=${await page.evaluate(() => document.querySelector('.session-row-item:focus-within .session-row')?.getAttribute('data-id') ?? '')}`;
  };
  const recorded: Record<string, unknown> = {};
  if (isPhone) {
    await page.locator('.phone-nav > .phone-nav-item[data-screen="board"]').click();
    await page.waitForTimeout(SETTLE_MS);
  }
  await shot('one-session');
  if (!isPhone) {
    await connectBoard();
    await page.waitForTimeout(SETTLE_MS * 2);
  }
  const savedOrderBeforeProbes = await readSavedSessionOrder(page);
  try {
    if (!isPhone) await startRailLog(page);
    await seedFixture(page, fixtureSessions(12));
    if (!isPhone) recorded.seedLog = await readRailLog(page);
    await shot('twelve-sessions');
    assert.deepEqual(await listMarkupFaults(page, isPhone), [], 'phone Board rows are li in a ul with no roles, flush with the list; the rail listbox holds no li');
    if (isPhone) recorded.phoneReorder = await probePhoneReorder(page, fixtureRequests, sessionId);
    if (isPhone) recorded.phoneMatchesRail = await probePhoneMatchesRail(page, sessionId, connectBoard, createBoard, shot);
    if (!isPhone) {
      recorded.minimizeBoard = await probeMinimizeBoard(page, sessionId, shot);
      recorded.turnOffBoards = await probeTurnOffBoards(page, sessionId, createBoard, shot);
      recorded.unsplit = await probeUnsplitSlot(page, sessionId, shot);
      recorded.fold = await probeFold(page, shot);
      recorded.hasMoveBefore = hasMoveBefore;
      recorded.midDrag = await probeMidDrag(page, shot);
      recorded.selection = await probeSelection(page);
      await shot('after-selection');
      recorded.touch = await probeTouch(page);
      recorded.sameXterm = await probeSameXterm(page, sessionId);
      recorded.reorder = await probeReorder(page);
      await shot('after-reorder');
      await seedFixture(page, fixtureSessions(30).slice(12));
      recorded.stableMap = await probeStableMap(page);
      await shot('thirty-sessions');
      recorded.removalConfirm = await probeRemovalConfirm(page, sessionId, connectBoard);
    }
  } finally {
    await saveSessionOrder(page, savedOrderBeforeProbes);
  }
  await removeCards(page, true, sessionId);
  await shot('back-to-one');
  if (isPhone) assert.equal((await focusReading(page)).activeElement, sessionId, 'removing the session whose phone Board row has focus moves focus to a neighboring row');
  await removeCards(page, false, sessionId);
  await shot('empty-roster');
  fs.writeFileSync(`${shotPrefix}--rail.json`, `${JSON.stringify({ recorded: { ...recorded, focusAtShot, noticesCleared, fixtureRequests }, markup }, null, 2)}\n`);
  return `${Object.keys(markup).length} rail states recorded`;
}

async function readSavedSessionOrder(page: Page): Promise<string[]> {
  return page.evaluate(async (settingsUrl) => {
    const settings = await import(settingsUrl) as { settingsPayloadSnapshot: () => { sessionOrder?: string[] } };
    return settings.settingsPayloadSnapshot().sessionOrder ?? [];
  }, SETTINGS_MODULE_URL);
}

async function saveSessionOrder(page: Page, sessionOrder: string[]): Promise<void> {
  const restoreFailure = await page.evaluate(async ({ order, updateUrl }) => {
    const update = await import(updateUrl) as { default: (input: { settings: { sessionOrder: string[] } }) => Promise<{ ok: boolean; cause?: string }> };
    const saved = await update.default({ settings: { sessionOrder: order } });
    return saved.ok ? null : (saved.cause ?? 'refused');
  }, { order: sessionOrder, updateUrl: UPDATE_SETTINGS_MODULE_URL });
  if (restoreFailure !== null) throw new Error(`restoring the saved session order failed: ${restoreFailure}`);
  await page.waitForTimeout(SETTLE_MS);
}

async function removeCenteredSessionWhileItsRowHasFocus(page: Page, neighborId: string): Promise<{ centered: string | null; cardWithFocus: string | null }> {
  const [removed] = fixtureSessions(1);
  if (!removed) throw new Error('no fixture session to remove');
  await page.locator(pillSelector(neighborId)).click();
  await seedFixture(page, [removed]);
  await page.locator(pillSelector(removed.id)).click();
  await page.waitForTimeout(SETTLE_MS);
  await page.locator(pillSelector(removed.id)).focus();
  await page.evaluate(async ({ id, ingestUrl }) => {
    const ingest = await import(ingestUrl) as IngestModule;
    ingest.ingestControlMessage({ type: 'session-removed', id });
  }, { id: removed.id, ingestUrl: INGEST_MODULE_URL });
  await page.waitForTimeout(SETTLE_MS);
  return page.evaluate(() => ({
    centered: document.querySelector('.focus-rail .session-row-item[data-viewed="true"] .session-row')?.getAttribute('data-id') ?? null,
    cardWithFocus: document.activeElement?.closest('.session-card')?.getAttribute('data-id') ?? null,
  }));
}

export async function assertRailFocusKept({ page, sessionId }: Pick<RailParityOptions, 'page' | 'sessionId'>): Promise<string> {
  await removeMoveBeforeWhenAsked(page);
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  const removedWhileFocused = await removeCenteredSessionWhileItsRowHasFocus(page, sessionId);
  await page.locator(pillSelector(sessionId)).click();
  await page.waitForTimeout(SETTLE_MS);
  await page.locator(pillSelector(sessionId)).focus();
  await startRailLog(page);
  await seedFixture(page, fixtureSessions(12));
  const rowsAdded: Record<string, unknown> & { log: string[] } = { ...await focusReading(page), log: await readRailLog(page) };
  await page.locator(pillSelector('rail-fixture-04')).click();
  await page.waitForTimeout(SETTLE_MS);
  const touch = await probeTouch(page) as { tap: { activeElement: string; log: string[] }; slidOffTouch: { activeElement: string } };
  await page.locator(pillSelector('rail-fixture-06')).focus();
  await startRailLog(page);
  await page.evaluate(async (settingsUrl) => {
    const settings = await import(settingsUrl) as { patchSettingsPayload: (patch: Record<string, unknown>) => void };
    settings.patchSettingsPayload({ sessionOrder: ['rail-fixture-06', 'rail-fixture-00', 'rail-fixture-09', 'rail-fixture-03'] });
  }, SETTINGS_MODULE_URL);
  await page.waitForTimeout(SETTLE_MS);
  const movesUp: Record<string, unknown> & { log: string[] } = { ...await focusReading(page), log: await readRailLog(page) };
  const readings = [
    ['removed row neighbor centered', removedWhileFocused.centered, sessionId],
    ['removed row input focus on neighbor card', removedWhileFocused.cardWithFocus, sessionId],
    ['rows added around the session', rowsAdded.log.includes('added focus-rail-list'), true],
    ['rows-added focus', rowsAdded.activeElement, sessionId],
    ['movesUp moves row 06', movesUp.log.includes('removed rail-fixture-06'), true],
    ['movesUp focus', movesUp.activeElement, 'rail-fixture-06'],
    ['tap moves row 03', touch.tap.log.includes('removed rail-fixture-03'), true],
    ['tap focus', touch.tap.activeElement, 'rail-fixture-03'],
    ['slid-off touch focus', touch.slidOffTouch.activeElement, 'rail-fixture-03'],
  ] as const;
  const wrong = readings.filter(([, actual, expected]) => actual !== expected).map(([name, actual, expected]) => `${name}: ${String(actual)}, expected ${String(expected)}`);
  if (wrong.length > 0) throw new Error(`focus left a row: ${wrong.join('; ')}`);
  return 'focus goes to the neighbor input when the focused session is removed, and stays on a row when rows are added around it and when the rail moves it (reorder, tap, slid-off touch)';
}

async function removeMoveBeforeWhenAsked(page: Page): Promise<boolean> {
  return page.evaluate((shouldRemove) => {
    if (shouldRemove) delete (Element.prototype as { moveBefore?: unknown }).moveBefore;
    return 'moveBefore' in Element.prototype;
  }, process.env.RAIL_NO_MOVE_BEFORE === '1');
}
