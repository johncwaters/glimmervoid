import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { FORGOTTEN_RESEND_SCOPE } from '../../shared/contracts/control/control-fields.ts';
import type { ControlFaultController } from './continuity.ts';

const CHROME_TIMEOUT_MS = 5000;
const SETTLE_MS = 400;
const UNKNOWN_OUTCOME_PATTERN = /^The connection dropped before the server answered/;
const REFUSAL_TEXT = 'Refused by the card-chrome case';
const FROZEN_MOTION_STYLE = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } .xterm, .session-row-elapsed, #server-health, .health-footer { visibility: hidden !important; }';
const MODULE_URLS = {
  registry: '/session-card/card-registry.ts',
  account: '/session-card/card-account.ts',
  model: '/session-card/card-model.ts',
  debug: '/session-card/card-debug.ts',
  problems: '/session-card/card-problems.ts',
  collections: '/state/define-collection.ts',
  settings: '/state/collections/settings.ts',
  accounts: '/state/collections/agent-accounts.ts',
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

export async function verifyCardChrome(options: CardChromeOptions): Promise<string> {
  await options.page.addStyleTag({ content: FROZEN_MOTION_STYLE });
  await seedCardChrome(options.page, options.sessionId);
  await verifySwitchAccount(options);
  await verifySwitchModel(options);
  options.faults.clearStubbedReplies();
  await verifyDebugOverlay(options);
  await verifyCardLines(options);
  return 'account and model dialogs, debug overlay and card lines keep their content, keys and focus';
}
