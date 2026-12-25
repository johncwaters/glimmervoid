import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';
import { saveTheme } from './card-chrome.ts';
import { removeCards } from './rail-parity.ts';

const STEP_TIMEOUT_MS = 20_000;
const POLL_MS = 50;
const SETTLE_MS = 400;
const LOADER_URL = '/onboarding/first-run-loader.ts';
const QUIET_VOID_WORKER_URL = '/onboarding/quiet-void-worker.ts';
const DEFINE_COLLECTION_URL = '/state/define-collection.ts';
const CONTROL_WS_URL = '/control-ws.ts';
const HOST_READY_CHANGES_URL = '/host-ready/host-ready-changes.ts';
const UI_STATE_URL = '/ui-state-core.ts';
const FOCUS_VIEW_URL = '/focus-view/focus-view.ts';
const NOTIFICATIONS_URL = '/notifications.ts';
const NO_SESSION_THEME_IDS = ['glimmer-light', 'glimmer'];
const HOST_READY_TEXTS = ['Harness host state one', 'Harness host state two', 'Harness host state three'] as const;
const HOME_MARK = 'data-harness-first-run-home';
const REFUSED_TEXT = 'refused by the harness';
const OWN_PROMPT_TEXT = 'Tidy the harness fixtures';
const FILTER_TEXT = 'gam';
const PROJECTS_ROOT = '/harness/projects';
const CLONED_SOURCE = 'https://github.com/harness/one';
const GITHUB_REPOS = ['harness/one', 'harness/two'].map((fullName) => ({ fullName, cloneUrl: `https://github.com/${fullName}`, isPrivate: false, pushedAt: null }));
const CLAUDE_AGENT = { id: 'claude-code', label: 'Claude Code', resolvable: true };
const SCANNED_NAMES = ['one', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
const EFFECT_RELAY_TEAR = 'EFFECT_RELAY_TEAR';
const UI_PREFS_KEY = 'glimmervoid-ui-prefs';

export interface FirstRunCheckResult {
  ok: boolean;
  detail: string;
}

interface FirstRunOptions {
  page: Page;
  faults: ControlFaultController;
  removeSession: () => Promise<boolean>;
  shotPrefix: string;
}

type TelemetryFrame = { event: string; properties: Record<string, unknown> };

type HostReadyStub = { shownText: string; isPushArmed: boolean };

function hostReadyReplyOf(text: string) {
  return { type: 'host-ready-result', hostReady: { rows: [{ id: 'github', state: 'needs-action', text, fix: null }] } };
}

function takeHostReadyPush(hostReady: HostReadyStub): { type: 'host-ready-changed'; timestamp: number } | undefined {
  if (!hostReady.isPushArmed) return undefined;
  hostReady.isPushArmed = false;
  return { type: 'host-ready-changed', timestamp: Date.now() };
}

function scannedProjects(baseMs: number) {
  return SCANNED_NAMES.map((name, index) => ({ name, path: `${PROJECTS_ROOT}/${name}`, isGit: true, hasCommits: true, lastActivityMs: baseMs - index * 60_000 }));
}

function stepRow(checklist: Locator, title: string): Locator {
  return checklist.locator('.first-run-step', { has: checklist.page().locator('.first-run-step-title', { hasText: title }) });
}

async function pollUntil(isDone: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isDone()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.fail(message);
}

async function expectStepState(checklist: Locator, title: string, state: string): Promise<void> {
  await stepRow(checklist, title).and(checklist.locator(`[data-state="${state}"]`)).waitFor({ timeout: STEP_TIMEOUT_MS }).catch(() => {
    assert.fail(`the ${title} step is ${state}`);
  });
}

async function watchTelemetry(page: Page): Promise<void> {
  await page.evaluate(() => {
    const recorded: unknown[] = [];
    Object.defineProperty(window, 'harnessFirstRunTelemetry', { value: recorded, configurable: true });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendAndRecord(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      if (typeof payload === 'string' && payload.includes('"dashboard-telemetry"')) recorded.push(JSON.parse(payload));
      return send.call(this, payload);
    };
  });
}

async function telemetryFrames(page: Page): Promise<TelemetryFrame[]> {
  return page.evaluate(() => (Reflect.get(window, 'harnessFirstRunTelemetry') ?? []) as TelemetryFrame[]);
}

async function refreshChecklist(page: Page, scanCount: () => number): Promise<void> {
  const scansBefore = scanCount();
  await page.evaluate(async (url) => {
    const loader = await import(url);
    loader.refreshFirstRunChecklist();
  }, LOADER_URL);
  await pollUntil(async () => scanCount() > scansBefore, 'a refresh scans the repositories again');
  await page.waitForTimeout(SETTLE_MS);
}

async function verifyRescan(checklist: Locator, rescanFlags: boolean[]): Promise<void> {
  await expectStepState(checklist, 'Agent CLI', 'current');
  const flagsBefore = rescanFlags.length;
  await checklist.getByRole('button', { name: 'Rescan', exact: true }).click();
  await pollUntil(async () => rescanFlags.length > flagsBefore, 'Rescan asks for the agents again');
  assert.equal(rescanFlags.at(-1), true, 'Rescan sends rescan true');
  const rescan = checklist.getByRole('button', { name: 'Rescan', exact: true });
  await pollUntil(async () => await rescan.isEnabled(), 'Rescan is enabled again once the answer lands');
  await checklist.getByText('Still missing after a rescan?').waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function takeChecklistAway(page: Page): Promise<void> {
  await page.evaluate(async ({ url, mark }) => {
    const checklist = document.querySelector('.first-run-checklist');
    checklist?.parentElement?.setAttribute(mark, '');
    const loader = await import(url);
    loader.showFirstRunChecklist(document.createElement('div'), true);
  }, { url: LOADER_URL, mark: HOME_MARK });
}

async function bringChecklistBack(page: Page): Promise<void> {
  await page.evaluate(async ({ url, mark }) => {
    const home = document.querySelector(`[${mark}]`);
    home?.removeAttribute(mark);
    const loader = await import(url);
    loader.showFirstRunChecklist(home, true);
  }, { url: LOADER_URL, mark: HOME_MARK });
}

async function isChecklistInPage(page: Page): Promise<boolean> {
  return page.evaluate(() => document.querySelector('.first-run-checklist') !== null);
}

async function expectHostReadyText(checklist: Locator, text: string, message: string): Promise<void> {
  await checklist.locator('.host-ready-text', { hasText: text }).waitFor({ timeout: STEP_TIMEOUT_MS }).catch(() => {
    assert.fail(message);
  });
}

async function verifyHostReadyRefresh(page: Page, checklist: Locator, hostReady: HostReadyStub, scanCount: () => number): Promise<void> {
  await expectHostReadyText(checklist, HOST_READY_TEXTS[0], 'the host-ready rows show the state the host reports');
  hostReady.shownText = HOST_READY_TEXTS[1];
  hostReady.isPushArmed = true;
  await refreshChecklist(page, scanCount);
  await expectHostReadyText(checklist, HOST_READY_TEXTS[1], 'a host change while the rows are shown repaints them');
  await takeChecklistAway(page);
  assert.equal(await isChecklistInPage(page), false, 'the checklist left the page');
  hostReady.shownText = HOST_READY_TEXTS[2];
  hostReady.isPushArmed = true;
  await page.evaluate(async ({ changesUrl, controlWsUrl }) => {
    const changes = await import(changesUrl);
    Reflect.set(window, 'harnessHostReadyChanges', 0);
    changes.refreshWhileShown(document.documentElement, () => { Reflect.set(window, 'harnessHostReadyChanges', Number(Reflect.get(window, 'harnessHostReadyChanges')) + 1); });
    const controlWs = await import(controlWsUrl);
    await controlWs.sendControlRequest('github-connection', {});
  }, { changesUrl: HOST_READY_CHANGES_URL, controlWsUrl: CONTROL_WS_URL });
  await pollUntil(async () => await page.evaluate(() => Number(Reflect.get(window, 'harnessHostReadyChanges')) > 0), 'the host change pushed while the checklist is away reaches the page');
  await bringChecklistBack(page);
  await expectHostReadyText(checklist, HOST_READY_TEXTS[2], 'the host-ready rows show the state current on return after a host change while away');
}

async function verifyCloneFinishedWhileAway(page: Page, checklist: Locator, finishClone: () => void): Promise<void> {
  const adder = checklist.locator('.repo-roots-adder');
  await adder.getByRole('button', { name: 'Clone harness/one' }).click();
  await adder.locator('.repo-roots-adder-repo-status[data-state="cloning"]').waitFor({ timeout: STEP_TIMEOUT_MS });
  await takeChecklistAway(page);
  assert.equal(await isChecklistInPage(page), false, 'the checklist left the page');
  finishClone();
  await page.evaluate(async ({ url, source }) => {
    const { applyCollectionServerMessage } = await import(url);
    applyCollectionServerMessage('repository-clones', { type: 'repository-clones', jobs: [{ source, name: 'one', state: 'done', progress: '' }] });
  }, { url: DEFINE_COLLECTION_URL, source: CLONED_SOURCE });
  await pollUntil(async () => (await telemetryFrames(page)).some((frame) => frame.event === 'operator_action' && frame.properties.action === 'clone-github'), 'a clone that finishes while the checklist is away is reported as added');
  assert.equal(await isChecklistInPage(page), false, 'the checklist stayed away while the clone finished');
  await bringChecklistBack(page);
  await expectStepState(checklist, 'Add a repository', 'done');
}

async function verifyRepoFilter(page: Page, checklist: Locator, scanCount: () => number, differences: string[]): Promise<void> {
  await expectStepState(checklist, 'Choose a repo', 'current');
  const filter = checklist.getByRole('searchbox', { name: 'Filter repos' });
  await filter.click();
  await filter.pressSequentially(FILTER_TEXT);
  await checklist.locator('.first-run-repo-row', { hasText: 'gamma' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await refreshChecklist(page, scanCount);
  const isFilterFocused = await page.evaluate(() => document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'search');
  if (!isFilterFocused) differences.push('a refresh took the focus off the repo filter');
  const keptFilter = await checklist.getByRole('searchbox', { name: 'Filter repos' }).inputValue();
  if (keptFilter !== FILTER_TEXT) differences.push(`a refresh changed the repo filter to "${keptFilter}"`);
  await checklist.getByRole('searchbox', { name: 'Filter repos' }).press('Enter');
  await expectStepState(checklist, 'Start a session', 'current');
  await checklist.getByText('In gamma').waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function verifyStartKeptAcrossRefresh(page: Page, checklist: Locator, scanCount: () => number, differences: string[]): Promise<void> {
  const startRow = stepRow(checklist, 'Start a session');
  await startRow.locator('summary', { hasText: 'Write my own prompt' }).click();
  await startRow.getByRole('textbox', { name: 'Your prompt' }).fill(OWN_PROMPT_TEXT);
  await startRow.locator('summary', { hasText: 'Show prompt' }).first().click();
  await refreshChecklist(page, scanCount);
  const ownPromptView = startRow.locator('details', { has: page.locator('summary', { hasText: 'Write my own prompt' }) });
  if (!await ownPromptView.evaluate((element) => (element as HTMLDetailsElement).open)) differences.push('a refresh closed Write my own prompt');
  const keptPrompt = await startRow.getByRole('textbox', { name: 'Your prompt' }).inputValue().catch(() => '');
  if (keptPrompt !== OWN_PROMPT_TEXT) differences.push(`a refresh changed the typed prompt to "${keptPrompt}"`);
  const taskPromptView = startRow.locator('details', { has: page.locator('summary', { hasText: 'Show prompt' }) }).first();
  if (!await taskPromptView.evaluate((element) => (element as HTMLDetailsElement).open)) differences.push('a refresh closed the first task\'s Show prompt');
}

async function verifyTaskStart(checklist: Locator, startFrames: Record<string, unknown>[]): Promise<void> {
  const startRow = stepRow(checklist, 'Start a session');
  const task = startRow.getByRole('button', { name: 'Map this repo on a board', exact: true });
  await task.click();
  await pollUntil(async () => startFrames.length > 0, 'a task start asks for a session');
  const [startFrame] = startFrames;
  assert.equal(startFrame?.path, `${PROJECTS_ROOT}/gamma`, 'a task start sends the chosen repo path');
  assert.match(String(startFrame?.prompt), /^Map this repository/, 'a task start sends the task prompt');
  await startRow.getByText(REFUSED_TEXT).waitFor({ timeout: STEP_TIMEOUT_MS });
  await pollUntil(async () => await task.isEnabled(), 'a refused start enables the tasks again');
}

function duplicateStepReports(frames: readonly TelemetryFrame[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const frame of frames) {
    if (frame.event !== 'onboarding_step') continue;
    const key = `${String(frame.properties.step)}:${String(frame.properties.state)}`;
    if (seen.has(key)) duplicates.push(key);
    seen.add(key);
  }
  return duplicates;
}

async function verifyNoSessionSelected(page: Page, shotPrefix: string): Promise<void> {
  if (await page.evaluate(() => document.documentElement.dataset.layout === 'phone')) return;
  await page.evaluate(async ({ uiStateUrl, focusViewUrl }) => {
    const { uiState } = await import(uiStateUrl) as { uiState: { dispatch: (action: 'focusSession', sessionId: null) => void } };
    const focusView = await import(focusViewUrl) as { refreshFocusRoster: () => void };
    uiState.dispatch('focusSession', null);
    focusView.refreshFocusRoster();
  }, { uiStateUrl: UI_STATE_URL, focusViewUrl: FOCUS_VIEW_URL });
  const empty = page.locator('#focus-center .focus-empty');
  await empty.waitFor({ timeout: STEP_TIMEOUT_MS });
  const title = empty.locator('.ui-empty-state-title');
  const description = empty.locator('.ui-empty-state-text');
  assert.equal(await title.isVisible() ? await title.textContent() : null, 'No session selected', 'with sessions and none focused, the center names that no session is selected');
  assert.equal(await description.isVisible() ? await description.textContent() : null, 'Select a session from the rail on the left to focus it here.', 'with sessions and none focused, the center says how to pick one');
  assert.equal(await empty.locator('.first-run-checklist').isVisible(), false, 'with sessions, the first-run checklist stays hidden');
  const startingThemeId = await saveTheme(page, NO_SESSION_THEME_IDS[0] ?? '');
  for (const themeId of NO_SESSION_THEME_IDS) {
    await saveTheme(page, themeId);
    await empty.screenshot({ path: `${shotPrefix}--no-session-${themeId}.png` });
  }
  if (startingThemeId !== null) await saveTheme(page, startingThemeId);
}

async function emptyStateSelectorOf(page: Page): Promise<string> {
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  return isPhone ? '.phone-empty' : '#focus-center .focus-empty';
}

async function showEmptyStateAsShownSessions(page: Page, hasShownSessions: boolean): Promise<string> {
  const emptySelector = await emptyStateSelectorOf(page);
  await page.evaluate(async ({ url, key, selector, hasShown }) => {
    const prefs = JSON.parse(localStorage.getItem(key) ?? '{}');
    localStorage.setItem(key, JSON.stringify({ ...prefs, hasShownSessions: hasShown }));
    const loader = await import(url);
    loader.showFirstRunChecklist(document.querySelector(selector), true);
  }, { url: LOADER_URL, key: UI_PREFS_KEY, selector: emptySelector, hasShown: hasShownSessions });
  return emptySelector;
}

async function notifyInBackground(page: Page): Promise<number> {
  return page.evaluate(async (url) => {
    const notifications = await import(url) as { alertFromNotify: (message: object) => void };
    const askCountOf = () => Number(Reflect.get(window, 'harnessPermissionAsks') ?? 0);
    if (Reflect.get(window, 'harnessPermissionAsks') === undefined) {
      Reflect.set(window, 'harnessPermissionAsks', 0);
      Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' });
      Object.defineProperty(Notification, 'requestPermission', { configurable: true, value: async () => {
        Reflect.set(window, 'harnessPermissionAsks', askCountOf() + 1);
        return 'default';
      } });
    }
    const focusCheck = document.hasFocus;
    document.hasFocus = () => false;
    try {
      notifications.alertFromNotify({ type: 'notify', session: 'harness-background', category: 'waiting', message: 'needs you' });
    } finally {
      document.hasFocus = focusCheck;
    }
    return askCountOf();
  }, NOTIFICATIONS_URL);
}

async function verifyNotifyPermissionTip(page: Page, shotPrefix: string): Promise<void> {
  if (await page.evaluate(() => document.documentElement.dataset.layout === 'phone')) return;
  const tip = page.locator('#notify-permission-notice');
  assert.equal(await tip.isVisible(), false, 'no notification tip before a session needs the operator');
  await notifyInBackground(page);
  await tip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await tip.screenshot({ path: `${shotPrefix}--notify-permission-tip.png` });
  await tip.getByRole('button', { name: 'Allow notifications', exact: true }).click();
  await tip.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
  assert.equal(await notifyInBackground(page), 1, 'Allow notifications asks the browser once, and a prompt closed unanswered does not bring the tip back');
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await tip.isVisible(), false, 'an answered tip stays closed');
}

async function verifyReturningBackdrop(page: Page, shotPrefix: string): Promise<void> {
  const emptySelector = await showEmptyStateAsShownSessions(page, true);
  const backdrop = page.locator(`${emptySelector} > .quiet-void`);
  await backdrop.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).catch(() => {
    assert.fail('with no sessions in a browser that has shown one, the empty state shows the quiet void backdrop');
  });
  assert.equal(await page.locator('.first-run-checklist').isVisible(), false, 'a returning browser gets no first-run checklist');
  const canvasBox = await backdrop.locator('canvas').boundingBox();
  assert.ok(canvasBox && canvasBox.width > 200 && canvasBox.height > 200, `the backdrop canvas covers the empty area at art scale, got ${JSON.stringify(canvasBox)}`);
  assert.ok(page.workers().some((worker) => worker.url().includes(QUIET_VOID_WORKER_URL)), 'the backdrop paints in its own worker, off the main thread');
  const backdropBox = await backdrop.boundingBox();
  assert.ok(backdropBox && backdropBox.width > 200 && backdropBox.height > 200, `the backdrop fills the empty area, got ${JSON.stringify(backdropBox)}`);
  assert.equal(await page.locator('[data-action="add-session"]').filter({ visible: true }).count(), 1, 'the Session row stays visible over the backdrop');
  await page.waitForTimeout(SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--first-run-returning-backdrop.png` });
  await showEmptyStateAsShownSessions(page, false);
  await backdrop.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
}

export async function verifyFirstRun({ page, faults, removeSession, shotPrefix }: FirstRunOptions): Promise<FirstRunCheckResult> {
  const relayTearPhases: string[] = [];
  let phase = 'load';
  const noteConsole = (message: ConsoleMessage) => {
    if (message.text().includes(EFFECT_RELAY_TEAR)) relayTearPhases.push(phase);
  };
  page.on('console', noteConsole);
  const rescanFlags: boolean[] = [];
  const startFrames: Record<string, unknown>[] = [];
  const differences: string[] = [];
  let isAgentInstalled = false;
  let isCloneFinished = false;
  let scans = 0;
  const baseMs = Date.now();
  const hostReady: HostReadyStub = { shownText: HOST_READY_TEXTS[0], isPushArmed: false };
  faults.stubRequestReply('host-ready', () => ({ reply: hostReadyReplyOf(hostReady.shownText) }));
  faults.stubRequestReply('list-agents', (frame) => {
    rescanFlags.push(frame.rescan === true);
    return { reply: { type: 'agents-listed', agents: isAgentInstalled ? [CLAUDE_AGENT] : [] } };
  });
  faults.stubRequestReply('scan-repo-roots', () => {
    scans += 1;
    const directories = isCloneFinished ? [{ root: PROJECTS_ROOT, projects: scannedProjects(baseMs) }] : [];
    return { reply: { type: 'repo-roots-scanned', directories, suggestions: [] }, push: takeHostReadyPush(hostReady) };
  });
  faults.stubRequestReply('github-connection', () => ({ reply: { type: 'github-connection-result', connection: { state: 'connected', login: 'harness', accounts: ['harness'], refreshTokenExpiresAtMs: 4_102_444_800_000, installUrl: 'https://github.com/apps/harness' } }, push: takeHostReadyPush(hostReady) }));
  faults.stubRequestReply('list-github-repos', () => ({ reply: { type: 'github-repos-listed', source: 'connection', repos: GITHUB_REPOS } }));
  faults.stubRequestReply('start-repository-clones', (_frame, nextSeq) => ({ reply: { type: 'repository-clones-result', appliedSeq: nextSeq }, push: { type: 'repository-clones', jobs: [{ source: CLONED_SOURCE, name: 'one', state: 'cloning', progress: '' }] } }));
  faults.stubRequestReply('add-session', (frame) => {
    startFrames.push(frame);
    return { reply: { type: 'error', message: REFUSED_TEXT } };
  });
  const checklist = page.locator('.first-run-checklist');
  const shoot = (name: string) => checklist.screenshot({ path: `${shotPrefix}--first-run-${name}.png` });
  try {
    await watchTelemetry(page);
    phase = 'no session selected';
    await verifyNoSessionSelected(page, shotPrefix);
    phase = 'load';
    assert.equal(await removeSession(), true, 'the seeded session is removed');
    await removeCards(page, false, '');
    await showEmptyStateAsShownSessions(page, false);
    await checklist.waitFor({ timeout: STEP_TIMEOUT_MS });
    phase = 'agent step';
    await verifyRescan(checklist, rescanFlags);
    await shoot('1-agent');
    isAgentInstalled = true;
    await checklist.getByRole('button', { name: 'Rescan', exact: true }).click();
    phase = 'repository step';
    await expectStepState(checklist, 'Add a repository', 'current');
    await checklist.locator('.repo-roots-adder-repo', { hasText: 'harness/one' }).waitFor({ timeout: STEP_TIMEOUT_MS });
    await shoot('2-repository');
    phase = 'host-ready refresh';
    await verifyHostReadyRefresh(page, checklist, hostReady, () => scans);
    phase = 'clone while away';
    await verifyCloneFinishedWhileAway(page, checklist, () => { isCloneFinished = true; });
    await shoot('3-returned');
    phase = 'choose repo step';
    await verifyRepoFilter(page, checklist, () => scans, differences);
    phase = 'start step';
    await verifyStartKeptAcrossRefresh(page, checklist, () => scans, differences);
    await shoot('4-start');
    await verifyTaskStart(checklist, startFrames);
    phase = 'notification tip';
    await verifyNotifyPermissionTip(page, shotPrefix);
    phase = 'returning backdrop';
    await verifyReturningBackdrop(page, shotPrefix);
    const duplicates = duplicateStepReports(await telemetryFrames(page));
    if (duplicates.length > 0) differences.push(`step changes reported more than once: ${duplicates.join(', ')}`);
    const relayTearText = relayTearPhases.length === 0 ? '' : `; ${EFFECT_RELAY_TEAR} on ${[...new Set(relayTearPhases)].join(', ')}`;
    if (differences.length > 0) return { ok: false, detail: `${differences.join('; ')}${relayTearText}` };
    return { ok: true, detail: `Rescan sends rescan true and comes back enabled, repository step with GitHub rows, host-ready rows repaint on a host change while shown and show the current state on return after a change while away, a clone finished while the checklist was away is shown done on return, repo filter focus and text kept across a refresh, typed prompt and open prompts kept across a refresh, a task start sends the repo path and a refusal enables the tasks again, a session needing you in a background desktop tab offers Allow notifications once, each step change reported once, a returning browser gets the quiet void backdrop and keeps the Session row${relayTearText}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `${phase}: ${message}${differences.length > 0 ? `; also ${differences.join('; ')}` : ''}` };
  } finally {
    page.off('console', noteConsole);
    faults.reset();
  }
}
