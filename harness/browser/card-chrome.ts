import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { FORGOTTEN_RESEND_SCOPE } from '../../shared/contracts/control/control-fields.ts';
import { TASK_TITLE_MAX_LENGTH, type SessionNameSource } from '../../shared/contracts/session.ts';
import type { ControlFaultController } from './continuity.ts';
import { doesFocusSettleOn, startMenuRecord } from './menu-record.ts';

const CHROME_TIMEOUT_MS = 5000;
const SETTLE_MS = 400;
const UNKNOWN_OUTCOME_PATTERN = /^The connection dropped before the server answered/;
const REFUSAL_TEXT = 'Refused by the card-chrome case';
const FROZEN_MOTION_STYLE = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } .xterm, .session-row-elapsed, #server-health { visibility: hidden !important; } .xterm-helper-textarea { visibility: visible !important; }';
const MODULE_URLS = {
  registry: '/session-card/card-registry.ts',
  account: '/session-card/card-account.ts',
  model: '/session-card/card-model.ts',
  debug: '/session-card/card-debug.ts',
  problems: '/session-card/card-problems.ts',
  collections: '/state/define-collection.ts',
  settings: '/state/collections/settings.ts',
  accounts: '/state/collections/agent-accounts.ts',
  wakes: '/session-card/session-wakes.ts',
  ingest: '/state/ingest.ts',
  lifecycle: '/session-card/lifecycle.ts',
  traceStore: '/trace-store.ts',
};

interface CardChromeOptions {
  page: Page;
  faults: ControlFaultController;
  sessionId: string;
  shotPrefix: string;
}

const SIGNED_IN = { state: 'signed-in', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null };
const SEEDED_ACCOUNT = { agent: 'claude-code', plan: null, detail: null, login: SIGNED_IN, usedBy: [], isPending: false, isDefault: false, lanes: [] };
const SEEDED_ACCOUNTS = [
  { ...SEEDED_ACCOUNT, accountId: null, label: 'This machine', isDefault: true },
  { ...SEEDED_ACCOUNT, accountId: 'team', label: 'Team' },
  { ...SEEDED_ACCOUNT, accountId: 'spare', label: 'Spare', login: { ...SIGNED_IN, state: 'signed-out' } },
];

async function seedCardChrome({ page, faults, sessionId }: CardChromeOptions): Promise<void> {
  faults.overrideServerFrames('agent-accounts', { accounts: SEEDED_ACCOUNTS });
  await page.evaluate(async ({ id, urls, accounts }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { agent: string }> };
    const ui = sessionUIs.get(id);
    if (!ui) throw new Error(`no card for ${id}`);
    ui.agent = 'claude-code';
    await import(urls.accounts);
    const collections = await import(urls.collections) as { applyCollectionServerMessage: (name: string, message: object) => void };
    collections.applyCollectionServerMessage('agent-accounts', { type: 'agent-accounts', accounts });
    const settings = await import(urls.settings) as { patchSettingsPayload: (patch: object) => void };
    const effort = { id: 'effort', label: 'Effort', choices: ['low', 'high'], defaultChoice: 'high' };
    settings.patchSettingsPayload({ agentModels: { agents: [{ agent: 'claude-code', error: null, checkedAt: null, models: [
      { id: 'model-one', label: 'Model One', aliases: [], isDefault: true, options: [effort] },
      { id: 'model-two', label: 'Model Two', aliases: [], isDefault: false, options: [effort] },
    ] }] } });
    const model = await import(urls.model) as { setSessionModelSelection: (sessionId: string, selection: object) => void };
    model.setSessionModelSelection(id, { agent: 'claude-code', model: 'model-gone', options: [] });
  }, { id: sessionId, urls: MODULE_URLS, accounts: SEEDED_ACCOUNTS });
}

async function callOnCard(page: Page, sessionId: string, moduleUrl: string, functionName: string, ...args: unknown[]): Promise<void> {
  await page.evaluate(async ({ url, name, callArguments }) => {
    const loaded = await import(url) as Record<string, (...given: unknown[]) => unknown>;
    loaded[name]?.(...callArguments);
  }, { url: moduleUrl, name: functionName, callArguments: [sessionId, ...args] });
  await page.waitForTimeout(SETTLE_MS);
}

async function openDebugOverlay(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, unknown> };
    const debug = await import(urls.debug) as Record<string, (ui: unknown, sessionId: string) => void>;
    debug.openDebugOverlay?.(sessionUIs.get(id), id);
  }, { id: sessionId, urls: MODULE_URLS });
}

function focusedText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (!active?.closest('.dialog')) return `outside the dialog: ${active?.className || active?.tagName}`;
    return active.getAttribute('aria-label') ?? active.textContent?.trim() ?? '';
  });
}

async function verifyUnknownOutcomeStandsAlone(faults: ControlFaultController, dialog: Locator, requestType: string): Promise<void> {
  faults.stubRequestReply(requestType, () => ({ reply: { type: 'error', message: REFUSAL_TEXT, scope: FORGOTTEN_RESEND_SCOPE } }));
  await dialog.getByRole('button', { name: 'Switch', exact: true }).click();
  await dialog.locator('.ui-error-line', { hasText: UNKNOWN_OUTCOME_PATTERN }).waitFor({ timeout: CHROME_TIMEOUT_MS });
}

function accountRowsOf(page: Page): Promise<{ label: string; isChecked: boolean }[]> {
  return page.locator('.session-menu [data-action="session-use-account"]').evaluateAll((rows) => rows.map((row) => ({ label: row.textContent?.trim() ?? '', isChecked: row.getAttribute('role') === 'menuitemradio' && row.getAttribute('aria-checked') === 'true' })));
}

async function chooseAccountRow(page: Page, label: string): Promise<void> {
  await pressSessionMenuTrigger(page);
  await page.locator('.session-menu [data-action="session-use-account"]', { hasText: label }).click();
  await assertSessionMenuGone(page, `choosing ${label}`);
}

async function verifySwitchAccount({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  assert.equal(await page.locator('.session-account, .session-account-switch').count(), 0, 'no header carries the account');
  const startingState = await page.evaluate(async ({ url, id }) => {
    const { sessionUIs } = await import(url) as { sessionUIs: Map<string, { currentState?: string }> };
    return sessionUIs.get(id)?.currentState ?? '';
  }, { url: MODULE_URLS.registry, id: sessionId });
  await changeMenuCard(page, sessionId, { state: 'IDLE' });
  await pressSessionMenuTrigger(page);
  assert.deepEqual(await accountRowsOf(page), [
    { label: 'Use This machine', isChecked: true },
    { label: 'Use Team', isChecked: false },
    { label: 'Use Spare (signed out)', isChecked: false },
  ], 'the menu lists every account and checks the current one');
  await page.screenshot({ path: `${shotPrefix}--account-rows.png` });
  await page.keyboard.press('Escape');
  await assertSessionMenuGone(page, 'Escape over the account rows');
  const sentAccountIds: unknown[] = [];
  faults.stubRequestReply('switch-session-account', (frame, nextSeq) => {
    sentAccountIds.push((frame as { accountId?: unknown }).accountId);
    return { reply: { type: 'switch-session-account-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } };
  });
  await chooseAccountRow(page, 'Use Team');
  await page.locator('#header-error-notice', { hasText: REFUSAL_TEXT }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.deepEqual(sentAccountIds, ['team'], 'an idle session switches on one tap, with no dialog');
  assert.equal(await page.locator('.dialog').count(), 0, 'an idle switch opens no dialog');
  const confirm = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: 'Switch account' }) });
  for (const midTurnState of ['RUNNING', 'WAITING']) {
    await changeMenuCard(page, sessionId, { state: midTurnState });
    await chooseAccountRow(page, 'Use Team');
    await confirm.waitFor({ timeout: CHROME_TIMEOUT_MS });
    assert.deepEqual(sentAccountIds, ['team'], `a ${midTurnState} session waits for the confirm`);
    await page.screenshot({ path: `${shotPrefix}--switch-account-confirm-${midTurnState}.png` });
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
  }
  await changeMenuCard(page, sessionId, { state: 'IDLE' });
  await chooseAccountRow(page, 'Use Spare (signed out)');
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(sentAccountIds, ['team'], 'a signed-out account opens its sign-in instead of switching');
  const signIn = page.locator('.dialog');
  await signIn.waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--account-sign-in.png` });
  await page.keyboard.press('Escape');
  await signIn.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
  faults.clearStubbedReplies();
  await changeMenuCard(page, sessionId, { state: startingState });
}

async function verifySwitchModel({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  await callOnCard(page, sessionId, MODULE_URLS.model, 'openSwitchModelDialog');
  const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: 'Change model' }) });
  const modelSelect = dialog.locator('select[aria-label="Model"]');
  await modelSelect.waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.equal(await focusedText(page), 'Cancel', 'the model dialog opens on Cancel');
  assert.equal(await modelSelect.inputValue(), 'model-gone', 'a model the catalog does not list stays the shown choice');
  await page.screenshot({ path: `${shotPrefix}--switch-model.png` });
  await modelSelect.focus();
  await modelSelect.selectOption('model-two');
  await page.waitForTimeout(SETTLE_MS);
  assert.ok(!(await focusedText(page)).startsWith('outside'), 'picking a model keeps focus in the dialog');
  const sentSetups: unknown[] = [];
  faults.stubRequestReply('switch-session-model', (request, nextSeq) => {
    sentSetups.push(request);
    return { reply: { type: 'switch-session-model-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } };
  });
  await dialog.getByRole('button', { name: 'Switch', exact: true }).focus();
  await page.keyboard.press('Enter');
  await dialog.locator('.ui-error-line', { hasText: REFUSAL_TEXT }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  assert.match(JSON.stringify(sentSetups), /model-two/, 'Switch sends the picked model');
  assert.ok(!(await focusedText(page)).startsWith('outside'), 'a refused model switch keeps focus in the dialog');
  assert.equal(await modelSelect.inputValue(), 'model-two', 'the picked model stays picked after the refusal');
  await page.screenshot({ path: `${shotPrefix}--switch-model-refused.png` });
  await verifyUnknownOutcomeStandsAlone(faults, dialog, 'switch-session-model');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
}

const DEBUG_PAYLOAD = {
  state: 'RUNNING',
  transitions: [{ timestamp: 1_700_000_000_000, from: 'IDLE', to: 'RUNNING', event: 'prompt', detail: { signal: 'working', source: 'hook', deferred: true } }],
  detection: { lastSignal: { signal: 'working', source: 'hook', confidence: 'high' }, hooksInjected: true, hookSeen: false, titleState: { lastKind: 'spinner', hasSeenSpinner: true }, agents: { active: 1, counted: 2, declared: 1, idleNames: 0, idleTasks: 3 }, gate: { heldForMs: 2500, seq: 4, lastActivitySeq: 3 } },
  decisions: [
    { ts: 1_700_000_001_000, kind: 'signal', signal: 'working', source: 'hook', action: 'transition', event: 'prompt' },
    { ts: 1_700_000_002_000, kind: 'gate', decision: 'gated', active: 2, repeats: 3 },
    { ts: 1_700_000_003_000, kind: 'notify', to: 'IDLE', reason: 'focused' },
    { ts: 1_700_000_004_000, kind: 'notify-state', category: '<b>waiting</b>', from: 'a', to: 'b' },
  ],
};

async function showDebugPayload(page: Page, sessionId: string, state: string): Promise<void> {
  await page.evaluate(async ({ url, message }) => {
    const debug = await import(url) as { handleDebugStateResponse: (message: object) => void };
    debug.handleDebugStateResponse(message);
  }, { url: MODULE_URLS.debug, message: { id: sessionId, payload: { ...DEBUG_PAYLOAD, state } } });
  await page.waitForTimeout(SETTLE_MS);
}

async function showUnreadableDebugPayload(page: Page, sessionId: string): Promise<string> {
  return page.evaluate(async ({ url, id }) => {
    const debug = await import(url) as { handleDebugStateResponse: (message: object) => void };
    try {
      debug.handleDebugStateResponse({ id, payload: { state: 'RUNNING' } });
      return '';
    } catch (error) {
      return String(error);
    }
  }, { url: MODULE_URLS.debug, id: sessionId });
}

async function verifyDebugOverlay({ page, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  await openDebugOverlay(page, sessionId);
  const overlay = page.locator(`.session-card[data-id="${sessionId}"] > .debug-overlay`);
  await overlay.waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  await showDebugPayload(page, sessionId, 'RUNNING');
  assert.match(await overlay.innerText(), /notify <b>waiting<\/b>/, 'server text in the overlay is text, not markup');
  await page.screenshot({ path: `${shotPrefix}--debug-overlay.png` });
  await overlay.locator('.debug-section').first().click();
  assert.ok(await overlay.isVisible(), 'a press inside the overlay leaves it open');
  const closeButton = overlay.getByRole('button', { name: 'Close debug overlay' });
  await closeButton.focus();
  assert.match(await showUnreadableDebugPayload(page, sessionId), /TypeError/, 'an unreadable debug state fails in its message handler');
  await showDebugPayload(page, sessionId, 'WAITING');
  assert.match(await overlay.innerText(), /WAITING/, 'a new debug state repaints the open overlay');
  await closeButton.click();
  await overlay.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
}

async function verifyCardLines({ page, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const card = page.locator(`.session-card[data-id="${sessionId}"]`);
  await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { currentState: string }> };
    const problems = await import(urls.problems) as Record<string, (...given: unknown[]) => void>;
    const ui = sessionUIs.get(id);
    if (!ui) throw new Error(`no card for ${id}`);
    const liveState = ui.currentState;
    ui.currentState = 'FAILED';
    problems.setSessionFailureReason?.(id, 'The agent exited with code 1');
    ui.currentState = liveState;
    problems.setSessionAttentionNotes?.(id, [{ origin: 'loop-guard', note: 'newest note', at: 2 }, { origin: 'loop-guard', note: 'older note', at: 1 }]);
  }, { id: sessionId, urls: MODULE_URLS });
  await page.waitForTimeout(SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--card-lines.png` });
  assert.equal(await card.locator('> .session-failure-reason').textContent(), 'The agent exited with code 1');
  assert.match(await card.locator('> .session-attention-note').innerText(), /newest note\s+1 more/);
  const noteDismissButton = card.locator('> .session-attention-note').getByRole('button', { name: 'Dismiss' });
  await noteDismissButton.focus();
  await callOnCard(page, sessionId, MODULE_URLS.problems, 'setSessionAttentionNotes', [{ origin: 'loop-guard', note: 'third note', at: 3 }]);
  assert.ok(await noteDismissButton.evaluate((element) => element === document.activeElement), 'a repainted line leaves focus on Dismiss');
  await page.keyboard.press('Enter');
  await callOnCard(page, sessionId, MODULE_URLS.problems, 'setSessionAttentionNotes', [{ origin: 'loop-guard', note: 'third note', at: 3 }]);
  assert.equal(await card.locator('> .session-attention-note').count(), 0, 'a dismissed note stays dismissed');
  await callOnCard(page, sessionId, MODULE_URLS.problems, 'setSessionFailureReason', null);
  assert.equal(await card.locator('> .session-failure-reason').count(), 0, 'the failure line leaves with its reason');
}

async function ingestFrame(page: Page, message: Record<string, unknown>): Promise<void> {
  await page.evaluate(async ({ url, frame }) => {
    const { ingestControlMessage } = await import(url) as { ingestControlMessage: (message: object) => void };
    ingestControlMessage(frame);
  }, { url: MODULE_URLS.ingest, frame: message });
  await page.waitForTimeout(SETTLE_MS);
}

async function verifyWakes({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const nextFireAt = await page.evaluate(() => new Date().setHours(23, 59, 0, 0));
  const wake = { kind: 'in', pattern: null, text: 'check the build', nextFireAt, nextFire: '' };
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [{ ...wake, id: 'w1' }, { ...wake, id: 'w2', kind: 'cron', pattern: '0 9 * * 1', text: 'weekly report' }] });
  await callOnCard(page, sessionId, MODULE_URLS.wakes, 'openSessionWakes');
  const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: /^Wakes$/ }) });
  await dialog.waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.ok(!(await focusedText(page)).startsWith('outside'), 'the wakes dialog takes focus');
  assert.equal(await dialog.getByRole('list', { name: 'Wakes set for this session' }).locator('.session-wake-row').count(), 2);
  assert.match(await dialog.innerText(), /w1\s+check the build[\s\S]*cron 0 9 \* \* 1\s+weekly report/);
  await page.screenshot({ path: `${shotPrefix}--wakes.png` });
  faults.failRequestType('cancel-wake', REFUSAL_TEXT);
  await dialog.getByRole('button', { name: 'Cancel wake w2' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await focusedText(page), 'Cancel wake w2', 'a refused cancel returns focus to the pressed button');
  await dialog.evaluate((element) => { (element as HTMLElement).focus(); });
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [{ ...wake, id: 'w1' }, { ...wake, id: 'w2' }, { ...wake, id: 'w3' }] });
  assert.ok(!(await focusedText(page)).startsWith('Cancel wake'), 'a later push moves no focus onto a refused cancel');
  faults.clearFailedRequestTypes();
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [] });
  assert.match(await dialog.innerText(), /No wakes are set for this session\./);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
}

async function verifyPullRequests({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  await runMenuItem(page, 'session-pull-requests');
  const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: /^Pull requests$/ }) });
  await dialog.waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await focusedText(page), 'Pull request URL or owner/repo#number', 'the Pull requests dialog opens in its field');
  await page.screenshot({ path: `${shotPrefix}--pull-requests.png` });
  const sentLinks: unknown[] = [];
  faults.stubRequestReply('link-session-pr', (request, nextSeq) => {
    sentLinks.push(request);
    return { reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq } };
  });
  await page.keyboard.type('not a pull request');
  await page.keyboard.press('Enter');
  await dialog.locator('.ui-error-line', { hasText: 'Enter a github.com pull request URL or owner/repo#number.' }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.equal(await focusedText(page), 'Pull request URL or owner/repo#number', 'a refused reference keeps focus in the field');
  await page.screenshot({ path: `${shotPrefix}--pull-requests-refused.png` });
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('acme/widgets#12');
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(sentLinks.length, 1, 'Enter sends one link');
  assert.match(JSON.stringify(sentLinks), /acme\/widgets#12/);
}

const SECRET_MARKER = 'made-up-marker-5b-not-a-secret';
const SECOND_CARD_ID = 'card-chrome-second';
const SAVE_TIMEOUT_MS = 600_000;
const SHORTENED_SAVE_TIMEOUT_MS = 4000;
const SECRET_CARD = { names: ['HARNESS_KEY'], reason: 'to run the smoke check', phase: 'asking', readingName: null, missingNames: ['HARNESS_KEY'], rejectedNames: [], from: 'the age file', failure: null };

async function shortenSaveTimeout(page: Page): Promise<void> {
  await page.evaluate(({ saveTimeoutMs, shortenedMs }) => {
    const nativeSetTimeout = window.setTimeout.bind(window);
    Reflect.set(window, 'setTimeout', (handler: TimerHandler, delayMs?: number, ...args: unknown[]) => nativeSetTimeout(handler, delayMs === saveTimeoutMs ? shortenedMs : delayMs, ...args));
  }, { saveTimeoutMs: SAVE_TIMEOUT_MS, shortenedMs: SHORTENED_SAVE_TIMEOUT_MS });
}

function placesHoldingMarker(page: Page, sessionId: string): Promise<string[]> {
  return page.evaluate(async ({ marker, id, urls }) => {
    const { traceSnapshot } = await import(urls.traceStore) as { traceSnapshot: () => unknown };
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { term: { selectAll: () => void; getSelection: () => string; clearSelection: () => void } | null }> };
    const term = sessionUIs.get(id)?.term;
    term?.selectAll();
    const terminalText = term?.getSelection() ?? '';
    term?.clearSelection();
    const textByPlace: Record<string, string> = {
      page: document.documentElement.outerHTML,
      notice: document.getElementById('header-error-notice')?.textContent ?? '',
      storage: JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
      address: location.href,
      trace: JSON.stringify(traceSnapshot()),
      terminal: terminalText,
    };
    for (const name of ['sessions', 'secrets', 'secret-approvals', 'session-wakes', 'agent-accounts', 'settings']) {
      const { default: collection } = await import(`/state/collections/${name}.ts`) as { default: { state: unknown } };
      textByPlace[name] = JSON.stringify(collection.state);
    }
    return Object.entries(textByPlace).filter(([, text]) => text.includes(marker)).map(([place]) => place);
  }, { marker: SECRET_MARKER, id: sessionId, urls: MODULE_URLS });
}

async function verifySecretRequest({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const consoleTexts: string[] = [];
  const recordConsole = (message: { text: () => string }): void => { consoleTexts.push(message.text()); };
  page.on('console', recordConsole);
  await shortenSaveTimeout(page);
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: SECRET_CARD });
  const isPhone = await page.locator('#phone-key-display').isVisible();
  if (isPhone) await page.locator('#phone-key-display').click();
  const request = page.locator(`${isPhone ? '.phone-screen[data-screen="display"]' : '#focus-pane-display'} .secret-request`);
  const field = request.locator('.secret-request-field-input');
  const allowOnce = request.getByRole('button', { name: 'Allow once' });
  const choices = request.locator('.secret-request-actions button');
  assert.match(await request.innerText(), /Agent wants HARNESS_KEY[\s\S]*the age file[\s\S]*commands[\s\S]*to run the smoke check/);
  await page.screenshot({ path: `${shotPrefix}--secret-idle.png` });
  assert.equal(await field.getAttribute('type'), 'password');
  await allowOnce.click();
  await request.locator('.ui-error-line', { hasText: 'Type a value for HARNESS_KEY first.' }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  await field.click();
  await page.keyboard.type(SECRET_MARKER);
  assert.equal(await request.locator('.ui-error-line').isVisible(), false, 'typing clears the field error');
  await page.screenshot({ path: `${shotPrefix}--secret-typed.png` });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, reason: 'a new reason' } });
  assert.equal(await field.inputValue(), SECRET_MARKER, 'a repainted card keeps the typed value');
  assert.ok(await field.evaluate((input) => input === document.activeElement), 'a repainted card leaves focus in the field being typed in');
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, phase: 'reading', readingName: 'HARNESS_KEY' } });
  assert.equal(await field.isVisible(), false, 'a card being read shows no field');
  await page.screenshot({ path: `${shotPrefix}--secret-reading.png` });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, phase: 'failed', failure: { message: 'The age file refused', detail: 'exit 1' } } });
  assert.equal(await field.inputValue(), SECRET_MARKER, 'a failed read keeps the typed value');
  await page.screenshot({ path: `${shotPrefix}--secret-failed.png` });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, rejectedNames: ['HARNESS_KEY'] } });
  await request.getByText('Agent reports HARNESS_KEY was rejected.').waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.equal(await field.isVisible(), true, 'a rejected age file value gets a field for its replacement');
  await page.screenshot({ path: `${shotPrefix}--secret-rejected-age.png` });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, missingNames: [], rejectedNames: ['HARNESS_KEY'], from: '1Password, vault Agents' } });
  await request.getByText('Agent reports HARNESS_KEY was rejected. Update your vault, then allow.').waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--secret-rejected-1password.png` });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: SECRET_CARD });
  await field.fill(SECRET_MARKER);
  await page.evaluate(async ({ id, url }) => {
    const lifecycle = await import(url) as Record<string, (...given: unknown[]) => void>;
    lifecycle.createSessionCard?.(id, 'second', 'DORMANT', {});
  }, { id: SECOND_CARD_ID, url: MODULE_URLS.lifecycle });
  await ingestFrame(page, { type: 'session-secret-request', id: SECOND_CARD_ID, card: SECRET_CARD });
  const sentDecisions: Record<string, unknown>[] = [];
  faults.setRequestTypeReplyDelayMs('secret-decision', SAVE_TIMEOUT_MS);
  faults.stubRequestReply('secret-decision', (frame, nextSeq) => {
    sentDecisions.push(frame);
    return { reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq } };
  });
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: { ...SECRET_CARD, from: 'a vault whose name takes the row to a second line on a phone' } });
  const readStatusRow = () => request.locator('.secret-request-status').evaluate((row) => ({ text: row instanceof HTMLElement ? row.innerText.replace(/\s+/g, ' ').trim() : '', height: row.getBoundingClientRect().height, cardHeight: row.closest('.secret-request')?.getBoundingClientRect().height }));
  const statusRowBefore = await readStatusRow();
  await allowOnce.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await readStatusRow(), { ...statusRowBefore, text: 'Waiting for the server' }, 'a pending choice says so in the status row and moves nothing');
  assert.deepEqual(await choices.evaluateAll((buttons) => buttons.map((choice) => (choice as HTMLButtonElement).disabled)), [true, true, true], 'the three choices stay disabled while a value is saved');
  await page.screenshot({ path: `${shotPrefix}--secret-saving.png` });
  await page.getByText(isPhone ? 'The server did not answer in time' : 'The server did not answer within 600 s.').first().waitFor({ timeout: SHORTENED_SAVE_TIMEOUT_MS + CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--secret-timeout.png` });
  assert.deepEqual(await readStatusRow(), statusRowBefore, 'a save that timed out brings the row text back');
  assert.deepEqual(await choices.evaluateAll((buttons) => buttons.map((choice) => (choice as HTMLButtonElement).disabled)), [false, false, false], 'a save that timed out enables the choices');
  assert.equal(await field.inputValue(), SECRET_MARKER, 'a save that timed out keeps the typed value');
  assert.ok(await allowOnce.evaluate((choice) => choice === document.activeElement), 'a save that timed out returns focus to the pressed choice');
  assert.equal(sentDecisions.length, 1, 'a value is sent once');
  assert.deepEqual(sentDecisions[0]?.newValuesByName, { HARNESS_KEY: SECRET_MARKER });
  assert.deepEqual(await placesHoldingMarker(page, sessionId), [], 'the typed value is only in its field');
  assert.deepEqual(consoleTexts.filter((text) => text.includes(SECRET_MARKER)), [], 'the typed value is in no console line');
  await page.evaluate(async ({ id, url }) => {
    const lifecycle = await import(url) as Record<string, (...given: unknown[]) => void>;
    lifecycle.removeSessionCard?.(id);
  }, { id: SECOND_CARD_ID, url: MODULE_URLS.lifecycle });
  await ingestFrame(page, { type: 'session-secret-request', id: SECOND_CARD_ID, card: null });
  faults.reset();
  await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { name?: string; currentState: string; agent: string }> };
    const lifecycle = await import(urls.lifecycle) as Record<string, (...given: unknown[]) => void>;
    const ui = sessionUIs.get(id);
    lifecycle.removeSessionCard?.(id);
    lifecycle.createSessionCard?.(id, 'rebuilt', ui?.currentState, {});
  }, { id: sessionId, urls: MODULE_URLS });
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await field.inputValue(), SECRET_MARKER, 'a rebuilt session card keeps the typed value');
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: null });
  assert.equal(await page.locator('.secret-request').count(), 0, 'the card leaves with its request');
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: SECRET_CARD });
  assert.equal(await field.inputValue(), '', 'a later request starts with an empty field');
  page.off('console', recordConsole);
}

const PHONE_TITLE_SELECTOR = '.phone-terminal-title';
const HELD_REFUSAL_MS = 3000;
const PHONE_NAME_SELECTOR = '.phone-terminal-name';

function watchTerminalInput(page: Page): Promise<void> {
  return page.evaluate(() => {
    const sentInputs: string[] = [];
    Reflect.set(window, '__cardChromeTerminalInput', sentInputs);
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function recordAndSend(frame) {
      send.call(this, frame);
      if (typeof frame !== 'string') return;
      let parsed: unknown = null;
      try { parsed = JSON.parse(frame); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (parsed && typeof parsed === 'object' && 'type' in parsed && parsed.type === 'input' && 'data' in parsed && typeof parsed.data === 'string') sentInputs.push(parsed.data);
    };
  });
}

const terminalInput = (page: Page): Promise<string[]> => page.evaluate(() => Reflect.get(window, '__cardChromeTerminalInput') as string[]);

async function typedTerminalInput(page: Page): Promise<string[]> {
  return (await terminalInput(page)).filter((data) => /^[\x20-\x7e\r]+$/.test(data));
}

function isTerminalFocused(page: Page): Promise<boolean> {
  return page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true);
}

async function showCardName(page: Page, id: string, newName: string, nameSource: SessionNameSource = 'configured'): Promise<void> {
  await ingestFrame(page, { type: 'session-renamed', id, newName, nameSource });
}

async function nameControls(page: Page) {
  const isPhone = await page.locator(PHONE_NAME_SELECTOR).isVisible();
  const name = isPhone ? page.locator(PHONE_NAME_SELECTOR) : page.locator('.pane-header .session-name').first();
  const heading = isPhone ? page.locator(PHONE_TITLE_SELECTOR) : name;
  return { isPhone, name, heading, open: () => isPhone ? name.click() : name.dblclick() };
}

async function verifyNameEditor({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  await showCardName(page, sessionId, 'before-edit');
  const { isPhone, name, heading, open } = await nameControls(page);
  const field = name.locator('input');
  const sentNames: unknown[] = [];
  let hasLiveTitle = false;
  faults.stubRequestReply('rename-session', (frame, nextSeq) => {
    sentNames.push(frame.newName);
    const reply = { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: hasLiveTitle ? nextSeq - 1 : nextSeq };
    if (hasLiveTitle) return { reply };
    return { reply, push: { type: 'session-renamed', id: sessionId, newName: frame.newName, nameSource: 'configured' } };
  });
  await watchTerminalInput(page);
  await open();
  assert.equal(await field.inputValue(), 'before-edit');
  await page.keyboard.type('refused name/');
  await page.screenshot({ path: `${shotPrefix}--name-editing.png` });
  await showCardName(page, sessionId, 'before-edit');
  assert.equal(await field.inputValue(), 'refused name/', 'a pushed name leaves the name being typed');
  await page.keyboard.press('Enter');
  await page.locator(`.session-card[data-id="${sessionId}"] .session-action-status`).getByText(/\S/).first().waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.equal(await field.inputValue(), 'refused name/', 'a refused rename keeps the typed name');
  assert.ok(await field.evaluate((input) => input === document.activeElement), 'a refused rename keeps focus in its field');
  await page.screenshot({ path: `${shotPrefix}--name-refused.png` });
  await page.keyboard.press('Escape');
  assert.equal(await field.count(), 0, 'Escape closes the name field');
  assert.equal(await heading.textContent(), 'before-edit', 'Escape restores the name');
  assert.equal(await isTerminalFocused(page), !isPhone, 'a finished rename returns focus to the terminal, except on the phone');
  await open();
  await page.keyboard.type('after-enter');
  await page.keyboard.press('Enter');
  assert.equal(await heading.textContent(), 'after-enter', 'Enter shows the new name');
  if (!isPhone) {
    for (const key of ['F2', 'Enter']) {
      await name.focus();
      await page.keyboard.press(key);
      assert.equal(await field.inputValue(), 'after-enter', `${key} on the name opens its field`);
      await page.keyboard.press('Escape');
    }
  }
  await open();
  await page.keyboard.type('after-blur');
  await field.evaluate((input) => input.blur());
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(sentNames, ['after-enter', 'after-blur'], 'each accepted name is sent once');
  if (isPhone) {
    hasLiveTitle = true;
    await showCardName(page, sessionId, 'Live task', 'custom');
    await name.click();
    assert.equal(await field.inputValue(), '', 'the live title is never copied into the starting name');
    await page.keyboard.type('Revised start');
    await page.keyboard.press('Enter');
    await name.filter({ hasText: 'Set starting name' }).waitFor({ timeout: CHROME_TIMEOUT_MS });
    assert.equal(sentNames.at(-1), 'Revised start');
    assert.equal(await heading.textContent(), 'Live task');
  }
  await showCardName(page, sessionId, 'after-blur');
  faults.clearStubbedReplies();
  assert.deepEqual(await typedTerminalInput(page), [], 'no typed character of a name reaches the terminal');
}

async function verifyKeyStripAfterTitle(page: Page, title: Locator): Promise<void> {
  await title.click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Send Escape', exact: true }).first().click();
  assert.equal((await terminalInput(page)).at(-1), '\x1b', 'a strip key reaches the terminal after a title edit');
  await page.getByRole('button', { name: 'Keyboard', exact: true }).click();
  assert.ok(await isTerminalFocused(page), 'the strip keyboard key focuses the terminal after a title edit');
  await page.keyboard.type('k');
  assert.deepEqual(await typedTerminalInput(page), ['k'], 'typing after a title edit reaches the terminal');
  await page.keyboard.press('Backspace');
  await page.getByRole('button', { name: 'Keyboard', exact: true }).click();
}

async function verifyRefusedNameAfterSwitch({ page, faults, sessionId }: CardChromeOptions): Promise<void> {
  const { isPhone, heading, open } = await nameControls(page);
  if (!isPhone) return;
  const otherId = 'card-chrome-other';
  await ingestFrame(page, { type: 'session-added', id: otherId, session: 'other-session', state: 'IDLE', path: '/repos/alpha', agent: 'claude-code', hasTerminal: false, stateSince: Date.now(), nameSource: 'configured', linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false });
  let refusals = 0;
  faults.setRequestTypeReplyDelayMs('rename-session', HELD_REFUSAL_MS);
  faults.stubRequestReply('rename-session', (_frame, nextSeq) => {
    refusals += 1;
    return { reply: { type: 'session-action-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } };
  });
  try {
    await open();
    await page.keyboard.type('refused-after-switch');
    await page.locator('[data-action="back-to-board"]').dispatchEvent('click');
    await page.locator(`.phone-board .session-row[data-id="${otherId}"]`).click();
    assert.equal(await heading.textContent(), 'other-session', 'the phone shows the other session before the refusal arrives');
    await page.waitForTimeout(HELD_REFUSAL_MS + SETTLE_MS);
    assert.equal(refusals, 1, 'leaving the session sends the name being typed once');
    assert.equal(await heading.textContent(), 'other-session', 'a refused rename of another session leaves the shown name alone');
  } finally {
    faults.reset();
  }
  await page.locator('[data-action="back-to-board"]').dispatchEvent('click');
  await page.locator(`.phone-board .session-row[data-id="${sessionId}"]`).click();
  await ingestFrame(page, { type: 'session-removed', id: otherId });
}

async function verifyPaneDragFromName(page: Page): Promise<void> {
  const nameBox = await page.locator('.pane-header .session-name').first().boundingBox();
  assert.ok(nameBox, 'the name is drawn in the pane header');
  const readDragStart = await page.evaluateHandle(() => {
    const dragStart = { isSeen: false, isPrevented: false };
    document.addEventListener('dragstart', (event) => {
      dragStart.isSeen = event.target instanceof Element && event.target.closest('.pane-header') !== null;
      dragStart.isPrevented = event.defaultPrevented;
    }, { once: true });
    return dragStart;
  });
  await page.mouse.move(nameBox.x + nameBox.width / 2, nameBox.y + nameBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(nameBox.x + nameBox.width / 2 + 30, nameBox.y + 60, { steps: 5 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.deepEqual(await readDragStart.jsonValue(), { isSeen: true, isPrevented: false }, 'a drag that starts on the name starts the pane drag');
}

async function verifyTitleEditor({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const isPhone = await page.locator(PHONE_NAME_SELECTOR).isVisible();
  const title = isPhone ? page.locator(PHONE_TITLE_SELECTOR) : page.locator('.pane-header .session-task-title').first();
  const field = title.locator('input');
  await showCardName(page, sessionId, 'A task', 'custom');
  const sentTitles: unknown[] = [];
  faults.stubRequestReply('set-session-title', (frame, nextSeq) => {
    sentTitles.push(frame.title);
    return {
      reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
      push: { type: 'session-renamed', id: sessionId, newName: frame.title, nameSource: 'custom' },
    };
  });
  await title.click();
  assert.equal(await field.inputValue(), 'A task');
  await page.keyboard.type('Being typed');
  await page.screenshot({ path: `${shotPrefix}--title-editing.png` });
  await showCardName(page, sessionId, 'Pushed while typing', 'custom');
  assert.equal(await field.inputValue(), 'Being typed', 'a pushed title leaves the title being typed');
  await page.keyboard.press('Escape');
  assert.equal(await title.textContent(), 'Pushed while typing', 'Escape shows the latest title');
  for (const key of ['Enter', ' ']) {
    await title.focus();
    await page.keyboard.press(key);
    assert.ok(await field.evaluate((input) => input === document.activeElement), `"${key}" on the title opens its field`);
    await page.keyboard.press('Escape');
  }
  await title.click();
  await page.keyboard.insertText('\u{1F600}'.repeat(TASK_TITLE_MAX_LENGTH + 5));
  assert.equal([...await field.inputValue()].length, TASK_TITLE_MAX_LENGTH, 'a title is cut at whole characters');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Sent by Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await field.count(), 0, 'a held Enter does not reopen the title');
  assert.ok(await title.evaluate((element) => element === document.activeElement), 'Enter leaves focus on the title');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  assert.deepEqual(sentTitles, ['Sent by Enter'], 'a title opened and closed without a change sends nothing');
  await title.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Sent by blur');
  await field.evaluate((input) => input.blur());
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(sentTitles, ['Sent by Enter', 'Sent by blur'], 'each title is sent once');
  faults.clearStubbedReplies();
  await showCardName(page, sessionId, 'before-edit');
  assert.deepEqual(await typedTerminalInput(page), [], 'no typed character of a title reaches the terminal');
  if (isPhone) await verifyKeyStripAfterTitle(page, title);
  if (isPhone) await verifyPhoneBarKeepsHeight(page, sessionId, shotPrefix);
}

const PHONE_BAR_TITLES = {
  configured: 'Rust firmware',
  automatic: 'Voice to text waveform overlay',
  custom: 'Retry failed billing exports from the queue and report each batch that still fails',
};
const PHONE_BAR_THEME_IDS = ['glimmer-light', 'glimmer'];

export async function saveTheme(page: Page, themeId: string): Promise<string | null> {
  return page.evaluate(async ({ themeUrl, prefsUrl, savedThemeId }) => {
    const theme = await import(themeUrl) as { applyTheme: (themeId: string) => void; currentThemeColors: () => { id: string | null } };
    const prefs = await import(prefsUrl) as { setThemeId: (themeId: string) => void };
    const previousThemeId = theme.currentThemeColors().id;
    prefs.setThemeId(savedThemeId);
    theme.applyTheme(savedThemeId);
    return previousThemeId;
  }, { themeUrl: '/theme.ts', prefsUrl: '/ui-prefs.ts', savedThemeId: themeId });
}

async function verifyPhoneBarKeepsHeight(page: Page, sessionId: string, shotPrefix: string): Promise<void> {
  const title = page.locator(PHONE_TITLE_SELECTOR);
  const startingThemeId = await saveTheme(page, PHONE_BAR_THEME_IDS[0] ?? '');
  const barHeights: number[] = [];
  for (const themeId of PHONE_BAR_THEME_IDS) {
    await saveTheme(page, themeId);
    for (const [index, source] of (['configured', 'automatic', 'custom'] as const).entries()) {
      await showCardName(page, sessionId, PHONE_BAR_TITLES[source], source);
      await page.waitForTimeout(SETTLE_MS);
      assert.equal(await title.textContent(), PHONE_BAR_TITLES[source], `the phone heading shows the ${source} name`);
      assert.equal(await page.locator(PHONE_NAME_SELECTOR).textContent(), 'Set starting name', 'the badge keeps the rename action without repeating the heading');
      const { barHeight } = await readPhoneBar(page);
      barHeights.push(barHeight);
      assert.equal(barHeight, barHeights[0], `a title change keeps the phone bar height (${themeId}, title ${index}: ${barHeights.join(', ')})`);
      const titleLines = await title.evaluate((element) => Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)));
      assert.equal(titleLines, 1, `the phone bar shows the title on one line (${themeId}, title ${index})`);
      await page.screenshot({ path: `${shotPrefix}--bar-title-${index}-${themeId}.png` });
    }
  }
  console.log(`phone bar heights ${JSON.stringify(barHeights)}`);
  await title.click();
  assert.equal(await title.locator('input').inputValue(), PHONE_BAR_TITLES.custom, 'the title field holds the whole title the bar cuts');
  await page.keyboard.press('Escape');
  await showCardName(page, sessionId, 'before-edit');
  if (startingThemeId !== null) await saveTheme(page, startingThemeId);
}

function readPhoneBar(page: Page): Promise<{ isNameWhole: boolean; nameLeft: number; nameTop: number; barHeight: number }> {
  return page.locator(PHONE_TITLE_SELECTOR).evaluate((name) => {
    const bar = name.closest('.phone-terminal-bar');
    if (!bar) throw new Error('no phone terminal bar');
    const { left, top } = name.getBoundingClientRect();
    return { isNameWhole: name.scrollWidth <= name.clientWidth, nameLeft: left, nameTop: top, barHeight: bar.getBoundingClientRect().height };
  });
}

async function verifyWakeChip({ page, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const chip = page.locator(`[data-wake-chip-for="${sessionId}"] .session-wake-chip`);
  assert.equal(await chip.count(), 0, 'a session with no wake shows no chip');
  const isPhone = await page.locator(PHONE_NAME_SELECTOR).isVisible();
  const barBeforeChip = isPhone ? await readPhoneBar(page) : null;
  if (barBeforeChip) {
    await page.screenshot({ path: `${shotPrefix}--no-wake-chip.png` });
    assert.ok(barBeforeChip.isNameWhole, `the phone bar shows the whole name with no wake set (${JSON.stringify(barBeforeChip)})`);
  }
  const nextFireAt = await page.evaluate(() => new Date().setHours(23, 59, 0, 0));
  const wake = { id: 'w1', kind: 'in', pattern: null, text: 'check the build', nextFireAt, nextFire: '' };
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [wake] });
  assert.match(await chip.innerText(), /wake 23:59/);
  await page.screenshot({ path: `${shotPrefix}--wake-chip.png` });
  if (barBeforeChip) {
    const barWithChip = await readPhoneBar(page);
    console.log(`phone bar without a chip ${JSON.stringify(barBeforeChip)}, with one ${JSON.stringify(barWithChip)}`);
    assert.deepEqual({ height: barWithChip.barHeight, left: barWithChip.nameLeft, top: barWithChip.nameTop }, { height: barBeforeChip.barHeight, left: barBeforeChip.nameLeft, top: barBeforeChip.nameTop }, 'a wake chip moves neither the phone bar nor the name');
  }
  const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: 'Wakes' }) });
  for (const open of [() => chip.click(), () => chip.press('Enter')]) {
    await open();
    await dialog.waitFor({ timeout: CHROME_TIMEOUT_MS });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
    assert.ok(await chip.evaluate((element) => element === document.activeElement), 'the closed Wakes dialog returns focus to the chip');
  }
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [] });
  assert.equal(await chip.count(), 0, 'the chip leaves with the last wake');
}

async function verifyServerRefusedName({ page, faults, sessionId }: CardChromeOptions): Promise<void> {
  const { heading, open } = await nameControls(page);
  const nameBefore = await heading.textContent();
  faults.stubRequestReply('rename-session', (_frame, nextSeq) => ({ reply: { type: 'session-action-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } }));
  await open();
  await page.keyboard.type('refused-by-server');
  await page.keyboard.press('Enter');
  await page.locator('#header-error-notice', { hasText: REFUSAL_TEXT }).getByRole('button', { name: 'Dismiss' }).click();
  assert.equal(await heading.textContent(), nameBefore, 'a rename the server refuses shows the stored name again');
  faults.clearStubbedReplies();
}

interface MenuCardFields {
  currentState: string;
  agent: string;
  parent: unknown;
  card: HTMLElement;
  menu: { refresh: () => void };
}

const MENU_TRIGGER = 'session-menu';
const MOVED_CARD_SESSION_ID = 'card-chrome-menu-other';

function sessionMenuOf(page: Page): Locator {
  return page.locator('.session-menu');
}

function sessionMenuTrigger(page: Page): Locator {
  return page.locator(`button[data-action="${MENU_TRIGGER}"]:visible`).first();
}

async function assertFocusOn(page: Page, action: string, reason: string): Promise<void> {
  assert.ok(await doesFocusSettleOn(page, action, CHROME_TIMEOUT_MS), reason);
}

async function assertSessionMenuGone(page: Page, reason: string): Promise<void> {
  const isGone = await page.waitForFunction(() => document.querySelector('.session-menu') === null && getComputedStyle(document.body).pointerEvents !== 'none', undefined, { timeout: CHROME_TIMEOUT_MS }).then(() => true, () => false);
  assert.ok(isGone, `${reason} leaves no menu and a page that takes presses`);
}

async function openSessionMenu(page: Page): Promise<void> {
  await sessionMenuTrigger(page).focus();
  await page.keyboard.press('Enter');
  await sessionMenuOf(page).waitFor({ timeout: CHROME_TIMEOUT_MS });
  const firstAction = (await shownMenuActions(page))[0] ?? '';
  await assertFocusOn(page, firstAction, 'a menu opened by key holds focus on its first item');
}

async function pressSessionMenuTrigger(page: Page): Promise<void> {
  const dismissNotice = page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' });
  if (await dismissNotice.isVisible()) await dismissNotice.click();
  await sessionMenuTrigger(page).click();
  await sessionMenuOf(page).waitFor({ timeout: CHROME_TIMEOUT_MS });
}

async function runMenuItem(page: Page, action: string): Promise<void> {
  await openSessionMenu(page);
  await page.locator(`.session-menu [data-action="${action}"]`).focus();
  await assertFocusOn(page, action, `${action} takes focus`);
  await page.keyboard.press('Enter');
  await assertSessionMenuGone(page, `choosing ${action}`);
}

function shownMenuActions(page: Page): Promise<string[]> {
  return page.locator('.session-menu [data-action]').evaluateAll((items) => items.map((item) => item instanceof HTMLElement ? item.dataset.action ?? '' : ''));
}

function changeMenuCard(page: Page, sessionId: string, change: { state?: string; agent?: string; parent?: unknown; isEphemeral?: boolean; isWorkspace?: boolean }): Promise<void> {
  return page.evaluate(async ({ url, id, edit }) => {
    const { sessionUIs } = await import(url) as { sessionUIs: Map<string, MenuCardFields> };
    const ui = sessionUIs.get(id);
    if (!ui) throw new Error(`no card for ${id}`);
    const setFlag = (name: string, value: string | null | undefined): void => {
      if (value === undefined) return;
      delete ui.card.dataset[name];
      if (value !== null) ui.card.dataset[name] = value;
    };
    if (edit.state !== undefined) ui.currentState = edit.state;
    if (edit.agent !== undefined) ui.agent = edit.agent;
    if (edit.parent !== undefined) ui.parent = edit.parent;
    setFlag('ephemeral', edit.isEphemeral === undefined ? undefined : edit.isEphemeral ? '' : null);
    setFlag('workspace', edit.isWorkspace === undefined ? undefined : edit.isWorkspace ? '' : null);
    ui.menu.refresh();
  }, { url: MODULE_URLS.registry, id: sessionId, edit: change });
}

async function verifyMenuKeys(page: Page, shotPrefix: string): Promise<void> {
  for (const key of ['Enter', 'ArrowDown']) {
    await sessionMenuTrigger(page).focus();
    await page.keyboard.press(key);
    await sessionMenuOf(page).waitFor({ timeout: CHROME_TIMEOUT_MS });
    const actions = await shownMenuActions(page);
    await assertFocusOn(page, actions[0] ?? '', `${key} on the trigger focuses the first item`);
    await page.keyboard.press('ArrowDown');
    await assertFocusOn(page, actions[1] ?? '', 'the down arrow moves to the next item');
    await page.keyboard.press('End');
    await assertFocusOn(page, 'session-remove', 'End moves to the last item');
    await page.keyboard.press('Home');
    await assertFocusOn(page, actions[0] ?? '', 'Home moves to the first item');
    await page.keyboard.press('Escape');
    await assertSessionMenuGone(page, 'Escape in the session menu');
    await assertFocusOn(page, MENU_TRIGGER, 'Escape returns focus to the trigger');
  }
  await pressSessionMenuTrigger(page);
  await page.screenshot({ path: `${shotPrefix}--session-menu.png` });
  const triggerBox = await sessionMenuTrigger(page).boundingBox();
  const menuBox = await sessionMenuOf(page).boundingBox();
  assert.ok(triggerBox && menuBox, 'the session menu and its trigger are laid out');
  assert.ok(Math.abs(triggerBox.x + triggerBox.width - (menuBox.x + menuBox.width)) < 5, `the menu ends where its trigger ends: ${JSON.stringify({ triggerBox, menuBox })}`);
  await page.mouse.click(5, 300);
  await assertSessionMenuGone(page, 'a press outside the session menu');
}

async function verifyMenuTypeAhead(page: Page): Promise<void> {
  const explainFailure = await startMenuRecord(page);
  await openSessionMenu(page);
  await page.keyboard.type('rest');
  const isOnRestart = await doesFocusSettleOn(page, 'session-restart', CHROME_TIMEOUT_MS);
  assert.ok(isOnRestart, await explainFailure('typed letters move to the matching item'));
  await page.keyboard.press('Escape');
  await assertSessionMenuGone(page, 'Escape after typed letters');
}

async function verifyMenuItems({ page, sessionId }: CardChromeOptions): Promise<void> {
  const live = await page.evaluate(async ({ url, id }) => {
    const { sessionUIs } = await import(url) as { sessionUIs: Map<string, MenuCardFields> };
    const ui = sessionUIs.get(id);
    return { state: ui?.currentState ?? '', agent: ui?.agent ?? '', parent: ui?.parent ?? null };
  }, { url: MODULE_URLS.registry, id: sessionId });
  const restore = { ...live, isEphemeral: false, isWorkspace: false };
  const rows = [
    { name: 'idle agent', change: { state: 'IDLE' }, shown: ['session-pull-requests', 'session-use-account', 'session-change-model', 'session-snooze', 'session-restart', 'session-remove'], absent: ['session-workspace-repos', 'session-wakes'] },
    { name: 'workspace', change: { isWorkspace: true }, shown: ['session-workspace-repos'], absent: [] },
    { name: 'ephemeral', change: { isEphemeral: true }, shown: ['session-restart'], absent: ['session-snooze'] },
    { name: 'dormant', change: { state: 'DORMANT' }, shown: ['session-restart'], absent: ['session-snooze'] },
    { name: 'child', change: { parent: { id: 'owner', mode: 'supervised' } }, shown: ['session-restart', 'session-remove'], absent: [] },
    { name: 'shell', change: { state: 'IDLE', agent: 'shell' }, shown: ['session-restart', 'session-remove'], absent: ['session-pull-requests', 'session-snooze', 'session-debug'] },
  ];
  try {
    for (const { name, change, shown, absent } of rows) {
      await changeMenuCard(page, sessionId, { ...restore, ...change });
      await openSessionMenu(page);
      const actions = await shownMenuActions(page);
      for (const action of shown) assert.ok(actions.includes(action), `${name} menu offers ${action}: ${actions.join(' ')}`);
      for (const action of absent) assert.ok(!actions.includes(action), `${name} menu leaves out ${action}: ${actions.join(' ')}`);
      const removeLabel = await page.locator('.session-menu [data-action="session-remove"]').innerText();
      assert.equal(removeLabel, name === 'shell' ? 'Remove terminal' : 'Remove session');
      await page.keyboard.press('Escape');
      await assertSessionMenuGone(page, `Escape in the ${name} menu`);
    }
  } finally {
    await changeMenuCard(page, sessionId, restore);
  }
}

async function verifyMenuPushes({ page, faults, sessionId }: CardChromeOptions): Promise<void> {
  await changeMenuCard(page, sessionId, { state: 'IDLE' });
  await openSessionMenu(page);
  await page.locator('.session-menu [data-action="session-pull-requests"]').focus();
  await changeMenuCard(page, sessionId, { isWorkspace: true });
  await assertFocusOn(page, 'session-pull-requests', 'an added item leaves focus on its item');
  await changeMenuCard(page, sessionId, { isWorkspace: false });
  await page.keyboard.press('Escape');
  await assertSessionMenuGone(page, 'Escape after pushes');
  const sentFrames: unknown[] = [];
  faults.stubRequestReply('snooze-session', (frame, nextSeq) => {
    sentFrames.push(frame.type);
    return { reply: { type: 'session-action-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } };
  });
  await changeMenuCard(page, sessionId, { state: 'IDLE' });
  await runMenuItem(page, 'session-snooze');
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(sentFrames, ['snooze-session'], 'Snooze sends its request once');
  faults.clearStubbedReplies();
}

async function verifyMenuDialogs({ page, sessionId }: CardChromeOptions): Promise<void> {
  const dialogs = [
    { action: 'session-pull-requests', title: 'Pull requests' },
    { action: 'session-change-model', title: 'Change model' },
    { action: 'session-restart', title: 'Restart' },
  ];
  await changeMenuCard(page, sessionId, { state: 'IDLE' });
  for (const { action, title } of dialogs) {
    await runMenuItem(page, action);
    const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: title }) });
    await dialog.waitFor({ timeout: CHROME_TIMEOUT_MS });
    await page.waitForTimeout(SETTLE_MS);
    assert.ok(!(await focusedText(page)).startsWith('outside'), `${title} opened from the menu holds focus`);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
    await assertFocusOn(page, MENU_TRIGGER, `the closed ${title} dialog returns focus to the menu trigger`);
  }
}

async function verifyMenuDebugItem({ page, sessionId }: CardChromeOptions): Promise<void> {
  const setDebugMode = (isOn: boolean) => page.evaluate(async ({ url, shouldShow }) => {
    const debug = await import(url) as { setDebugMode: (on: boolean) => void };
    debug.setDebugMode(shouldShow);
  }, { url: MODULE_URLS.debug, shouldShow: isOn });
  const overlay = page.locator(`.session-card[data-id="${sessionId}"] > .debug-overlay`);
  await setDebugMode(true);
  try {
    await pressSessionMenuTrigger(page);
    await page.locator('.session-menu [data-action="session-debug"]').click();
    await assertSessionMenuGone(page, 'choosing Debug state');
    await page.waitForTimeout(SETTLE_MS);
    assert.ok(await overlay.isVisible(), 'the press that chose Debug state leaves the overlay open');
    await page.evaluate(() => document.body.click());
    await overlay.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
  } finally {
    await setDebugMode(false);
  }
}

async function selectOtherSession(page: Page, id: string): Promise<void> {
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="back-to-board"]')?.click());
  await page.locator(`.session-row[data-id="${id}"]`).first().dispatchEvent('click');
}

function readFocusedElement(page: Page): Promise<{ cardId: string | null; isTextInput: boolean; isInMenu: boolean; name: string }> {
  return page.evaluate(() => {
    const focused = document.activeElement;
    return {
      cardId: focused?.closest<HTMLElement>('.session-card')?.dataset.id ?? null,
      isTextInput: focused instanceof HTMLTextAreaElement,
      isInMenu: focused !== null && focused.closest('.session-menu') !== null,
      name: focused instanceof HTMLElement ? focused.dataset.action ?? focused.className : 'none',
    };
  });
}

async function verifyFocusAroundOpenMenu(page: Page, sessionId: string): Promise<void> {
  await openSessionMenu(page);
  await selectOtherSession(page, sessionId);
  await page.waitForTimeout(SETTLE_MS);
  await assertSessionMenuGone(page, 'showing the first session again with the menu open');
  const afterShowing = await readFocusedElement(page);
  assert.ok(afterShowing.isTextInput && afterShowing.cardId === sessionId, `another session shown with the menu open holds the focus in its own input (${JSON.stringify(afterShowing)})`);
  await openSessionMenu(page);
  const shownDigit = await page.locator('.session-row[data-id]:visible').evaluateAll((rows, id) => rows.findIndex((row) => row instanceof HTMLElement && row.dataset.id === id) + 1, sessionId);
  assert.ok(shownDigit >= 1 && shownDigit <= 9, `the shown session has a shortcut digit (${shownDigit})`);
  await page.keyboard.press(`Alt+Digit${shownDigit}`);
  await page.waitForTimeout(SETTLE_MS);
  const afterShortcut = await readFocusedElement(page);
  assert.ok(await sessionMenuOf(page).isVisible() && afterShortcut.isInMenu, `the shortcut of the session already shown leaves the focus in its open menu (${JSON.stringify(afterShortcut)})`);
  await page.keyboard.press('Escape');
  await assertSessionMenuGone(page, 'Escape after the shortcut');
  await selectOtherSession(page, MOVED_CARD_SESSION_ID);
  await page.waitForTimeout(SETTLE_MS);
}

async function verifyMenuOnMovedCard({ page, sessionId }: CardChromeOptions): Promise<void> {
  const other = { type: 'session-added', id: MOVED_CARD_SESSION_ID, session: 'menu-other', state: 'IDLE', path: '/repos/alpha', agent: 'claude-code', hasTerminal: false, stateSince: Date.now(), nameSource: 'configured', linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false };
  await ingestFrame(page, other);
  await openSessionMenu(page);
  await selectOtherSession(page, MOVED_CARD_SESSION_ID);
  await page.waitForTimeout(SETTLE_MS);
  await assertSessionMenuGone(page, 'showing another session with the menu open');
  if (!await page.locator(PHONE_NAME_SELECTOR).isVisible()) await verifyFocusAroundOpenMenu(page, sessionId);
  await openSessionMenu(page);
  await ingestFrame(page, { type: 'session-removed', id: MOVED_CARD_SESSION_ID });
  await assertSessionMenuGone(page, 'a session removed with its menu open');
  await selectOtherSession(page, sessionId);
  await page.waitForTimeout(SETTLE_MS);
  await openSessionMenu(page);
  await page.keyboard.press('Escape');
  await assertSessionMenuGone(page, 'Escape after the card came back');
}

async function verifySessionMenu(options: CardChromeOptions): Promise<void> {
  const { page, faults, sessionId, shotPrefix } = options;
  const live = await page.evaluate(async ({ url, id }) => {
    const { sessionUIs } = await import(url) as { sessionUIs: Map<string, MenuCardFields> };
    return sessionUIs.get(id)?.currentState ?? '';
  }, { url: MODULE_URLS.registry, id: sessionId });
  const releaseServerPushes = faults.holdCollectionPushesUntilReleased();
  try {
    await changeMenuCard(page, sessionId, { state: 'IDLE' });
    await verifyMenuKeys(page, shotPrefix);
    await verifyMenuItems(options);
    await verifyMenuPushes(options);
    await verifyMenuDialogs(options);
    await verifyMenuDebugItem(options);
    await verifyMenuOnMovedCard(options);
    await verifyMenuTypeAhead(page);
    await changeMenuCard(page, sessionId, { state: live });
  } finally {
    releaseServerPushes();
  }
}

export async function verifyCardChrome(options: CardChromeOptions): Promise<string> {
  await options.page.addStyleTag({ content: FROZEN_MOTION_STYLE });
  await seedCardChrome(options);
  await verifyNameEditor(options);
  await verifyTitleEditor(options);
  if (!await options.page.locator(PHONE_NAME_SELECTOR).isVisible()) await verifyPaneDragFromName(options.page);
  await verifyWakeChip(options);
  await verifySwitchAccount(options);
  await verifySwitchModel(options);
  options.faults.clearStubbedReplies();
  await verifyDebugOverlay(options);
  await verifyCardLines(options);
  await verifyWakes(options);
  await verifyPullRequests(options);
  await verifySessionMenu(options);
  await verifyServerRefusedName(options);
  await verifyRefusedNameAfterSwitch(options);
  await verifySecretRequest(options);
  return 'name and title editors, session menu, wake chip, account, model, wakes and pull request dialogs, debug overlay, card lines and secret request keep their content, keys and focus';
}
