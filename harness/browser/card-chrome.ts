import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { FORGOTTEN_RESEND_SCOPE } from '../../shared/contracts/control/control-fields.ts';
import { TASK_TITLE_MAX_LENGTH } from '../../shared/contracts/session.ts';
import type { ControlFaultController } from './continuity.ts';

const CHROME_TIMEOUT_MS = 5000;
const SETTLE_MS = 400;
const UNKNOWN_OUTCOME_PATTERN = /^The connection dropped before the server answered/;
const REFUSAL_TEXT = 'Refused by the card-chrome case';
const FROZEN_MOTION_STYLE = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } .xterm, .session-row-elapsed, #server-health, .health-footer { visibility: hidden !important; } .xterm-helper-textarea { visibility: visible !important; }';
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

async function seedCardChrome(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { agent: string }> };
    const ui = sessionUIs.get(id);
    if (!ui) throw new Error(`no card for ${id}`);
    ui.agent = 'claude-code';
    await import(urls.accounts);
    const collections = await import(urls.collections) as { applyCollectionServerMessage: (name: string, message: object) => void };
    const signedIn = { state: 'signed-in', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null };
    const account = { agent: 'claude-code', plan: null, detail: null, login: signedIn, usedBy: [], isPending: false, isDefault: false, lanes: [] };
    collections.applyCollectionServerMessage('agent-accounts', { type: 'agent-accounts', accounts: [
      { ...account, accountId: null, label: 'This machine', isDefault: true },
      { ...account, accountId: 'team', label: 'Team' },
      { ...account, accountId: 'spare', label: 'Spare', login: { ...signedIn, state: 'signed-out' } },
    ] });
    const settings = await import(urls.settings) as { patchSettingsPayload: (patch: object) => void };
    const effort = { id: 'effort', label: 'Effort', choices: ['low', 'high'], defaultChoice: 'high' };
    settings.patchSettingsPayload({ agentModels: { agents: [{ agent: 'claude-code', error: null, checkedAt: null, models: [
      { id: 'model-one', label: 'Model One', aliases: [], isDefault: true, options: [effort] },
      { id: 'model-two', label: 'Model Two', aliases: [], isDefault: false, options: [effort] },
    ] }], openrouter: { models: [], error: null, checkedAt: null } } });
    const model = await import(urls.model) as { setSessionModelSelection: (sessionId: string, selection: object) => void };
    model.setSessionModelSelection(id, { agent: 'claude-code', model: 'model-gone', options: [] });
  }, { id: sessionId, urls: MODULE_URLS });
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
  await dialog.locator('.dialog-error', { hasText: UNKNOWN_OUTCOME_PATTERN }).waitFor({ timeout: CHROME_TIMEOUT_MS });
}

async function verifySwitchAccount({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  await callOnCard(page, sessionId, MODULE_URLS.account, 'openSwitchAccountDialog');
  const dialog = page.locator('.dialog', { has: page.locator('.dialog-title', { hasText: 'Switch account' }) });
  await dialog.waitFor({ timeout: CHROME_TIMEOUT_MS });
  assert.equal(await focusedText(page), 'Cancel', 'the account dialog opens on Cancel');
  await page.screenshot({ path: `${shotPrefix}--switch-account.png` });
  await dialog.getByText('Spare (signed out)').click();
  faults.stubRequestReply('switch-session-account', (_frame, nextSeq) => ({ reply: { type: 'switch-session-account-result', id: sessionId, ok: false, error: REFUSAL_TEXT, needsSignIn: true, appliedSeq: nextSeq } }));
  await dialog.getByRole('button', { name: 'Switch', exact: true }).focus();
  await page.keyboard.press('Enter');
  await dialog.locator('.dialog-error', { hasText: REFUSAL_TEXT }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  assert.ok(!(await focusedText(page)).startsWith('outside'), 'a refused account switch keeps focus in the dialog');
  assert.ok(await dialog.getByRole('button', { name: 'Sign in' }).isVisible(), 'a signed-out account offers Sign in');
  assert.ok(await dialog.getByRole('radio', { name: 'Spare (signed out)' }).isChecked(), 'the picked account stays picked after the refusal');
  await page.screenshot({ path: `${shotPrefix}--switch-account-refused.png` });
  await verifyUnknownOutcomeStandsAlone(faults, dialog, 'switch-session-account');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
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
  await dialog.locator('.dialog-error', { hasText: REFUSAL_TEXT }).waitFor({ timeout: CHROME_TIMEOUT_MS });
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
    const decision = { ts: 1_700_000_000_000, sessionId: id };
    problems.seedManagerDecisions?.(id, [], 0);
    problems.addManagerDecision?.(id, { ...decision, seq: 1, outcome: 'answered', by: 'rule', rule: 'Take recommended', answers: { Deploy: 'Yes' } });
    problems.addManagerDecision?.(id, { ...decision, seq: 2, outcome: 'escalated', questions: ['Delete the branch'], reason: 'destructive' });
    problems.openManagerDecisionLine?.(id);
  }, { id: sessionId, urls: MODULE_URLS });
  await page.waitForTimeout(SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--card-lines.png` });
  assert.equal(await card.locator('> .session-failure-reason').innerText(), 'The agent exited with code 1');
  assert.match(await card.locator('> .session-attention-note').innerText(), /newest note\s+1 more/);
  const managerLine = card.locator('> .session-manager-line');
  assert.match(await managerLine.innerText(), /Passed to you: Delete the branch \(destructive\)\s+1 earlier/);
  const decisionText = managerLine.getByRole('button', { name: /^Passed to you/ });
  await decisionText.focus();
  await page.keyboard.press('Enter');
  assert.equal(await decisionText.getAttribute('aria-expanded'), 'true', 'Enter on the decision text expands it');
  const historyButton = managerLine.getByRole('button', { name: 'History' });
  await historyButton.focus();
  await page.keyboard.press('Enter');
  assert.equal(await managerLine.locator('.session-manager-history li').count(), 2, 'History lists both decisions');
  assert.equal(await historyButton.getAttribute('aria-expanded'), 'true');
  await page.screenshot({ path: `${shotPrefix}--card-lines-history.png` });
  await callOnCard(page, sessionId, MODULE_URLS.problems, 'setSessionAttentionNotes', [{ origin: 'loop-guard', note: 'third note', at: 3 }]);
  assert.ok(await historyButton.evaluate((element) => element === document.activeElement), 'a repainted line leaves focus on History');
  await card.locator('> .session-attention-note').getByRole('button', { name: 'Dismiss' }).click();
  await callOnCard(page, sessionId, MODULE_URLS.problems, 'setSessionAttentionNotes', [{ origin: 'loop-guard', note: 'third note', at: 3 }]);
  assert.equal(await card.locator('> .session-attention-note').count(), 0, 'a dismissed note stays dismissed');
  await managerLine.getByRole('button', { name: 'Dismiss' }).click();
  await managerLine.waitFor({ state: 'detached', timeout: CHROME_TIMEOUT_MS });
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
  await page.evaluate(() => { document.querySelector<HTMLButtonElement>('.overflow-link-pr')?.click(); });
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
  await dialog.locator('.dialog-error', { hasText: 'Enter a github.com pull request URL or owner/repo#number.' }).waitFor({ timeout: CHROME_TIMEOUT_MS });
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
const SECRET_CARD = { names: ['HARNESS_KEY'], reason: 'to run the smoke check', phase: 'asking', readingName: null, missingNames: ['HARNESS_KEY'], from: 'the age file', failure: null };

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
  const request = page.locator(`.session-card[data-id="${sessionId}"] .secret-request`);
  const field = request.locator('.secret-request-field-input');
  const allowOnce = request.getByRole('button', { name: 'Allow once' });
  const choices = request.locator('.secret-request-actions button');
  await page.screenshot({ path: `${shotPrefix}--secret-idle.png` });
  assert.match(await request.innerText(), /Agent wants HARNESS_KEY[\s\S]*the age file[\s\S]*to run the smoke check/);
  assert.equal(await field.getAttribute('type'), 'password');
  await allowOnce.click();
  await request.locator('.secret-request-field-error', { hasText: 'Type a value for HARNESS_KEY first.' }).waitFor({ timeout: CHROME_TIMEOUT_MS });
  await field.click();
  await page.keyboard.type(SECRET_MARKER);
  assert.equal(await request.locator('.secret-request-field-error').isVisible(), false, 'typing clears the field error');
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
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: SECRET_CARD });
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
  await page.getByText('The server did not answer within 600 s.').first().waitFor({ timeout: SHORTENED_SAVE_TIMEOUT_MS + CHROME_TIMEOUT_MS });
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
  assert.deepEqual(await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { card: HTMLElement }> };
    return [...sessionUIs.get(id)?.card.querySelectorAll<HTMLInputElement>('.secret-request-field-input') ?? []].map((input) => input.value);
  }, { id: sessionId, urls: MODULE_URLS }), [SECRET_MARKER], 'a rebuilt session card keeps the typed value');
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: null });
  assert.equal(await page.locator('.secret-request').count(), 0, 'the card leaves with its request');
  await ingestFrame(page, { type: 'session-secret-request', id: sessionId, card: SECRET_CARD });
  assert.equal(await page.evaluate(async ({ id, urls }) => {
    const { sessionUIs } = await import(urls.registry) as { sessionUIs: Map<string, { card: HTMLElement }> };
    return sessionUIs.get(id)?.card.querySelector<HTMLInputElement>('.secret-request-field-input')?.value;
  }, { id: sessionId, urls: MODULE_URLS }), '', 'a later request starts with an empty field');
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
      const input = typeof frame === 'string' ? /^\{"type":"input","data":(".*")\}$/.exec(frame)?.[1] : undefined;
      if (input) sentInputs.push(String(JSON.parse(input)));
      send.call(this, frame);
    };
  });
}

function terminalInput(page: Page): Promise<string[]> {
  return page.evaluate(() => Reflect.get(window, '__cardChromeTerminalInput') as string[]);
}

async function typedTerminalInput(page: Page): Promise<string[]> {
  return (await terminalInput(page)).filter((data) => /^[\x20-\x7e\r]+$/.test(data));
}

function isTerminalFocused(page: Page): Promise<boolean> {
  return page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true);
}

async function showCardName(page: Page, sessionId: string, name: string): Promise<void> {
  await page.evaluate(async ({ id, shownName, url }) => {
    const lifecycle = await import(url) as Record<string, (...given: unknown[]) => void>;
    lifecycle.renameSessionCard?.(id, shownName);
  }, { id: sessionId, shownName: name, url: MODULE_URLS.lifecycle });
}

async function showCardTitle(page: Page, sessionId: string, title: string | null): Promise<void> {
  await page.evaluate(async ({ id, shownTitle, url }) => {
    const lifecycle = await import(url) as Record<string, (...given: unknown[]) => void>;
    lifecycle.setSessionTaskTitle?.(id, shownTitle, true);
  }, { id: sessionId, shownTitle: title, url: MODULE_URLS.lifecycle });
}

async function verifyNameEditor({ page, faults, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const isPhone = await page.locator(PHONE_NAME_SELECTOR).isVisible();
  await showCardTitle(page, sessionId, null);
  await showCardName(page, sessionId, 'before-edit');
  const name = isPhone ? page.locator(PHONE_NAME_SELECTOR) : page.locator('.pane-header .session-name').first();
  const field = name.locator('input');
  const sentNames: unknown[] = [];
  faults.stubRequestReply('rename-session', (frame, nextSeq) => {
    sentNames.push(frame.newName);
    return { reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq } };
  });
  await watchTerminalInput(page);
  await name.dblclick();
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
  assert.equal(await name.textContent(), 'before-edit', 'Escape restores the name');
  assert.equal(await isTerminalFocused(page), !isPhone, 'a finished rename returns focus to the terminal, except on the phone');
  await name.dblclick();
  await page.keyboard.type('after-enter');
  await page.keyboard.press('Enter');
  assert.equal(await name.textContent(), 'after-enter', 'Enter shows the new name');
  await showCardName(page, sessionId, 'after-enter');
  if (!isPhone) {
    for (const key of ['F2', 'Enter']) {
      await name.focus();
      await page.keyboard.press(key);
      assert.equal(await field.inputValue(), 'after-enter', `${key} on the name opens its field`);
      await page.keyboard.press('Escape');
    }
  }
  await name.dblclick();
  await page.keyboard.type('after-blur');
  await field.evaluate((input) => input.blur());
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(sentNames, ['after-enter', 'after-blur'], 'each accepted name is sent once');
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
  const name = page.locator(PHONE_NAME_SELECTOR);
  if (!await name.isVisible()) return;
  const otherId = 'card-chrome-other';
  await ingestFrame(page, { type: 'session-added', id: otherId, session: 'other-session', state: 'IDLE', path: '/repos/alpha', agent: 'claude-code', agentDrawsAlternateScreen: false, hasTerminal: false, stateSince: Date.now(), taskTitle: null, taskTitleIsCustom: false, linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false });
  let refusals = 0;
  faults.setRequestTypeReplyDelayMs('rename-session', HELD_REFUSAL_MS);
  faults.stubRequestReply('rename-session', (_frame, nextSeq) => {
    refusals += 1;
    return { reply: { type: 'session-action-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } };
  });
  try {
    await name.dispatchEvent('dblclick');
    await page.keyboard.type('refused-after-switch');
    await page.locator('[data-action="back-to-board"]').dispatchEvent('click');
    await page.locator(`.phone-board .session-row[data-id="${otherId}"]`).click();
    assert.equal(await name.textContent(), 'other-session', 'the phone shows the other session before the refusal arrives');
    await page.waitForTimeout(HELD_REFUSAL_MS + SETTLE_MS);
    assert.equal(refusals, 1, 'leaving the session sends the name being typed once');
    assert.equal(await name.textContent(), 'other-session', 'a refused rename of another session leaves the shown name alone');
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
  await showCardTitle(page, sessionId, 'A task');
  const sentTitles: unknown[] = [];
  faults.stubRequestReply('set-session-title', (frame, nextSeq) => {
    sentTitles.push(frame.title);
    return { reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq } };
  });
  await title.click();
  assert.equal(await field.inputValue(), 'A task');
  await page.keyboard.type('Being typed');
  await page.screenshot({ path: `${shotPrefix}--title-editing.png` });
  await showCardTitle(page, sessionId, 'Pushed while typing');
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
  await showCardTitle(page, sessionId, null);
  assert.deepEqual(await typedTerminalInput(page), [], 'no typed character of a title reaches the terminal');
  if (isPhone) await verifyKeyStripAfterTitle(page, title);
}

async function verifyWakeChip({ page, sessionId, shotPrefix }: CardChromeOptions): Promise<void> {
  const chip = page.locator(`[data-wake-chip-for="${sessionId}"] .session-wake-chip`);
  assert.equal(await chip.count(), 0, 'a session with no wake shows no chip');
  const nextFireAt = await page.evaluate(() => new Date().setHours(23, 59, 0, 0));
  const wake = { id: 'w1', kind: 'in', pattern: null, text: 'check the build', nextFireAt, nextFire: '' };
  await ingestFrame(page, { type: 'session-wakes', id: sessionId, wakes: [wake] });
  assert.match(await chip.innerText(), /wake 23:59/);
  await page.screenshot({ path: `${shotPrefix}--wake-chip.png` });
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
  const isPhone = await page.locator(PHONE_NAME_SELECTOR).isVisible();
  const name = isPhone ? page.locator(PHONE_NAME_SELECTOR) : page.locator('.pane-header .session-name').first();
  const nameBefore = await name.textContent();
  faults.stubRequestReply('rename-session', (_frame, nextSeq) => ({ reply: { type: 'session-action-result', id: sessionId, ok: false, error: REFUSAL_TEXT, appliedSeq: nextSeq } }));
  await name.dispatchEvent('dblclick');
  await page.keyboard.type('refused-by-server');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await name.textContent(), nameBefore, 'a rename the server refuses shows the stored name again');
  faults.clearStubbedReplies();
}

export async function verifyCardChrome(options: CardChromeOptions): Promise<string> {
  await options.page.addStyleTag({ content: FROZEN_MOTION_STYLE });
  await seedCardChrome(options.page, options.sessionId);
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
  await verifyServerRefusedName(options);
  await verifyRefusedNameAfterSwitch(options);
  await verifySecretRequest(options);
  return 'name and title editors, wake chip, account, model, wakes and pull request dialogs, debug overlay, card lines and secret request keep their content, keys and focus';
}
