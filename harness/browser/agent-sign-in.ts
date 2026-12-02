import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';

const STEP_TIMEOUT_MS = 10_000;
const DIALOGS_URL = '/dialogs.ts';
const DEFINE_COLLECTION_URL = '/state/define-collection.ts';
const AGENT_LOGINS_URL = '/agent-logins.ts';
const THEME_URL = '/theme.ts';
const LIGHT_THEME_ID = 'glimmer-light';
const ACCOUNT_ID = 'harness-sign-in';
const LABEL_MARKER = 'harness-label-marker';
const DETAIL_MARKER = 'harness-detail-marker';
const ACCOUNT_PLAN_MARKER = 'harness-account-plan-marker';
const VERIFICATION_URL_MARKER = 'https://example.test/harness-url-marker';
const USER_CODE_MARKER = 'HARNESS-CODE-MARKER';
const PASTED_CODE_MARKER = 'harness-pasted-marker';
const STATUS_EMAIL_MARKER = 'harness-email-marker@example.test';
const STATUS_PLAN_MARKER = 'harness-status-plan-marker';
const REFUSAL_TEXT = 'harness refusal';
const SIGN_IN_FAILED_TEXT = 'The sign-in did not go through.';
const STARTING_TEXT = 'Starting the sign-in.';
const STOPPING_TEXT = 'Stopping the sign-in.';
const SENDING_CODE_TEXT = 'Sending the code.';
const ALLOWED_LABELS = new Set(['Close', 'Stop sign-in', 'Submit code', 'Start sign-in']);
const SECRET_MARKERS = [VERIFICATION_URL_MARKER, USER_CODE_MARKER, PASTED_CODE_MARKER, STATUS_EMAIL_MARKER, STATUS_PLAN_MARKER, ACCOUNT_PLAN_MARKER];
const UNSHOWN_MARKERS = [STATUS_EMAIL_MARKER, STATUS_PLAN_MARKER, ACCOUNT_PLAN_MARKER];
const SIGN_IN_COMPONENT_MARK = 'AgentSignIn';

interface SignInCheckResult {
  ok: boolean;
  detail: string;
}

interface AgentSignInOptions {
  page: Page;
  faults: ControlFaultController;
  shotPrefix: string;
}

type LoginState = 'signed-in' | 'signed-out' | 'connecting';

interface LoginShape {
  state: LoginState;
  verificationUrl: string | null;
  userCode: string | null;
  needsPastedCode: boolean;
}

function accountWith(login: LoginShape): Record<string, unknown> {
  return {
    agent: 'claude-code',
    accountId: ACCOUNT_ID,
    label: LABEL_MARKER,
    plan: ACCOUNT_PLAN_MARKER,
    detail: DETAIL_MARKER,
    usedBy: [],
    lanes: [],
    isDefault: false,
    isPending: false,
    login: { ...login, reason: null },
  };
}

const SIGNED_OUT: LoginShape = { state: 'signed-out', verificationUrl: null, userCode: null, needsPastedCode: false };
const CONNECTING_WITH_CODE: LoginShape = { state: 'connecting', verificationUrl: VERIFICATION_URL_MARKER, userCode: USER_CODE_MARKER, needsPastedCode: false };
const CONNECTING_WITH_PASTE: LoginShape = { state: 'connecting', verificationUrl: null, userCode: null, needsPastedCode: true };
const SIGNED_IN: LoginShape = { state: 'signed-in', verificationUrl: null, userCode: null, needsPastedCode: false };

function acceptedReply(nextSeq: number): Record<string, unknown> {
  return { type: 'agent-accounts-result', ok: true, accountId: ACCOUNT_ID, appliedSeq: nextSeq };
}

async function showTheme(page: Page, themeId: string | null): Promise<string | null> {
  return page.evaluate(async ({ themeUrl, nextThemeId }) => {
    const theme = await import(themeUrl);
    const shownThemeId = theme.currentThemeColors().id;
    if (nextThemeId !== null) theme.applyTheme(nextThemeId);
    return shownThemeId;
  }, { themeUrl: THEME_URL, nextThemeId: themeId });
}

async function shootBothSchemes(page: Page, pathStem: string): Promise<void> {
  await page.screenshot({ path: `${pathStem}-dark.png` });
  const darkThemeId = await showTheme(page, LIGHT_THEME_ID);
  await page.screenshot({ path: `${pathStem}-light.png` });
  await showTheme(page, darkThemeId);
}

function withoutMarkers(text: string): string {
  return SECRET_MARKERS.reduce((scrubbed, marker) => scrubbed.split(marker).join('[marker]'), text);
}

async function textOf(locator: Locator): Promise<string> {
  return ((await locator.textContent()) ?? '').trim();
}

async function visibleButtonLabels(actions: Locator): Promise<string[]> {
  const buttons = actions.locator('button:visible');
  const labels: string[] = [];
  for (let index = 0; index < await buttons.count(); index += 1) labels.push(await textOf(buttons.nth(index)));
  return labels;
}

async function expectButtons(actions: Locator, expected: readonly string[], stage: string): Promise<void> {
  const labels = await visibleButtonLabels(actions);
  for (const label of labels) assert.ok(ALLOWED_LABELS.has(label), `${stage}: every button keeps one of the four constant labels (saw ${label})`);
  assert.deepEqual(labels, expected, `${stage}: the buttons shown`);
}

async function expectMarkersAbsent(page: Page, consoleLines: readonly string[], stage: string): Promise<void> {
  const shown = await page.evaluate((markers) => {
    const notices = document.querySelector('#notice-stack');
    const surfaces = [document.body.innerHTML, document.body.innerText, notices?.innerHTML ?? '', document.title];
    return markers.filter((marker) => surfaces.some((surface) => surface.includes(marker)));
  }, UNSHOWN_MARKERS);
  assert.equal(shown.length, 0, `${stage}: no account plan or status-update marker reaches the page (${shown.length} found)`);
  const logged = SECRET_MARKERS.filter((marker) => consoleLines.some((line) => line.includes(marker)));
  assert.equal(logged.length, 0, `${stage}: no stub marker reaches the console log the harness keeps (${logged.length} found)`);
}

async function seedAndOpen(page: Page, faults: ControlFaultController, account: Record<string, unknown>): Promise<void> {
  const accounts = [account];
  faults.overrideServerFrames('agent-accounts', { accounts });
  faults.stubRequestReply('get-agent-accounts', (_frame, nextSeq) => ({ reply: { type: 'agent-accounts', accounts, seq: nextSeq } }));
  await page.evaluate(async ({ dialogsUrl, defineCollectionUrl, seededAccounts, accountId }) => {
    const collection = await import(defineCollectionUrl);
    collection.applyCollectionServerMessage('agent-accounts', { type: 'agent-accounts', accounts: seededAccounts });
    const dialogs = await import(dialogsUrl);
    dialogs.openAgentAccountDialog('claude-code', accountId);
  }, { dialogsUrl: DIALOGS_URL, defineCollectionUrl: DEFINE_COLLECTION_URL, seededAccounts: accounts, accountId: ACCOUNT_ID });
}

async function showAccounts(page: Page, faults: ControlFaultController, login: LoginShape): Promise<void> {
  const accounts = [accountWith(login)];
  faults.overrideServerFrames('agent-accounts', { accounts });
  await page.evaluate(async ({ defineCollectionUrl, seededAccounts }) => {
    const collection = await import(defineCollectionUrl);
    collection.applyCollectionServerMessage('agent-accounts', { type: 'agent-accounts', accounts: seededAccounts });
  }, { defineCollectionUrl: DEFINE_COLLECTION_URL, seededAccounts: accounts });
}

export async function verifyAgentSignIn(options: AgentSignInOptions): Promise<SignInCheckResult> {
  const { page, faults, shotPrefix } = options;
  const consoleLines: string[] = [];
  const componentErrors: string[] = [];
  const onConsole = (message: ConsoleMessage): void => {
    consoleLines.push(message.text());
    if (message.type() === 'error' && message.text().includes(SIGN_IN_COMPONENT_MARK)) componentErrors.push(message.type());
  };
  const onPageError = (error: Error): void => { consoleLines.push(error.message); };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  try {
    await seedAndOpen(page, faults, accountWith(SIGNED_OUT));
    const dialog = page.locator('.dialog-overlay [role="dialog"]').filter({ has: page.locator('#agent-connect-title') });
    await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    const actions = dialog.locator('.dialog-actions');
    const state = dialog.locator('#agent-connect-state');
    const status = dialog.locator('.agent-connect-status');
    assert.equal(await textOf(dialog.locator('#agent-connect-title')), `Sign in to ${LABEL_MARKER}`, 'the title names the account');
    assert.equal(await dialog.getAttribute('aria-labelledby'), 'agent-connect-title', 'the dialog is named by its title');
    assert.equal(await textOf(state), `${LABEL_MARKER} is signed out.`, 'a signed-out account says so');
    await expectButtons(actions, ['Close', 'Start sign-in'], 'signed out');
    await shootBothSchemes(page, `${shotPrefix}-agent-sign-in-signed-out`);

    const signInFrames: Record<string, unknown>[] = [];
    faults.stubRequestReply('agent-account-sign-in', (frame, nextSeq) => {
      signInFrames.push(frame);
      return { reply: acceptedReply(nextSeq) };
    });
    const releaseSignIn = faults.holdReplyUntilReleased('agent-account-sign-in');
    const startButton = actions.getByRole('button', { name: 'Start sign-in', exact: true });
    await startButton.click();
    await status.filter({ hasText: STARTING_TEXT }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await expectButtons(actions, ['Close', 'Start sign-in'], 'sign-in in flight');
    assert.equal(await startButton.isDisabled(), true, 'Start sign-in is disabled while its request is out');
    releaseSignIn();
    await status.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await showAccounts(page, faults, CONNECTING_WITH_CODE);
    await state.filter({ hasText: 'The sign-in is waiting for you.' }).waitFor({ timeout: STEP_TIMEOUT_MS });
    assert.deepEqual(signInFrames.map((frame) => frame.accountId), [ACCOUNT_ID], 'Start sign-in sends one sign-in request for the account');
    const link = dialog.locator('#agent-connect-link');
    assert.equal(await link.getAttribute('href'), VERIFICATION_URL_MARKER, 'the link opens the verification page');
    assert.equal(await textOf(link), VERIFICATION_URL_MARKER, 'the link names the verification page');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer', 'the link opens without an opener');
    assert.equal(await textOf(dialog.locator('#agent-connect-code')), USER_CODE_MARKER, 'the device code shows');
    await expectButtons(actions, ['Close', 'Stop sign-in'], 'connecting with a device code');
    await shootBothSchemes(page, `${shotPrefix}-agent-sign-in-device-code`);

    await showAccounts(page, faults, CONNECTING_WITH_PASTE);
    const pasteInput = dialog.locator('#agent-connect-paste');
    await pasteInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await dialog.locator('#agent-connect-code').count(), 0, 'no device code shows once the page asks for a pasted code');
    assert.equal(await dialog.locator('#agent-connect-link').count(), 0, 'a paste prompt with no sign-in page link still shows the paste field');
    assert.equal(await pasteInput.getAttribute('autocomplete'), 'off', 'the paste field opts out of autofill');
    await expectButtons(actions, ['Close', 'Stop sign-in', 'Submit code'], 'connecting with a pasted code');

    const codeFrames: Record<string, unknown>[] = [];
    faults.stubRequestReply('agent-account-code', (frame) => {
      codeFrames.push(frame);
      return { reply: { type: 'error', message: REFUSAL_TEXT } };
    });
    await pasteInput.fill(PASTED_CODE_MARKER);
    await pasteInput.press('Enter');
    await status.filter({ hasText: SIGN_IN_FAILED_TEXT }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(codeFrames.length, 1, 'Enter in the paste field sends one code request');
    assert.equal(codeFrames[0]?.code, PASTED_CODE_MARKER, 'the code request carries the pasted code');
    assert.equal(await pasteInput.inputValue(), '', 'the paste field empties once the code is sent');
    assert.equal(await status.getAttribute('data-tone'), 'error', 'a refused code shows as an error beside the buttons');
    await expectButtons(actions, ['Close', 'Stop sign-in', 'Submit code'], 'refused code');
    await shootBothSchemes(page, `${shotPrefix}-agent-sign-in-refused`);

    faults.stubRequestReply('agent-account-code', (frame, nextSeq) => {
      codeFrames.push(frame);
      return { reply: acceptedReply(nextSeq) };
    });
    const cancelFrames: Record<string, unknown>[] = [];
    faults.stubRequestReply('agent-account-cancel', (frame, nextSeq) => {
      cancelFrames.push(frame);
      return { reply: acceptedReply(nextSeq) };
    });
    const submitButton = actions.getByRole('button', { name: 'Submit code', exact: true });
    const stopButton = actions.getByRole('button', { name: 'Stop sign-in', exact: true });
    const releaseCode = faults.holdReplyUntilReleased('agent-account-code');
    const releaseCancel = faults.holdReplyUntilReleased('agent-account-cancel');
    await pasteInput.fill(PASTED_CODE_MARKER);
    await pasteInput.press('Enter');
    await status.filter({ hasText: SENDING_CODE_TEXT }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await pasteInput.press('Enter');
    await stopButton.click();
    await status.filter({ hasText: STOPPING_TEXT }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(cancelFrames.length, 1, 'Stop sign-in reaches the server while the code request is out');
    assert.equal(codeFrames.length, 2, 'Enter again while the code request is out sends no second code');
    assert.equal(await submitButton.isDisabled(), true, 'Submit code stays disabled while its own request is out, after Stop sign-in is pressed');
    releaseCode();
    await actions.locator('button:not([disabled])', { hasText: 'Submit code' }).waitFor({ timeout: STEP_TIMEOUT_MS });
    assert.equal(await stopButton.isDisabled(), true, 'Stop sign-in stays disabled while its own request is out, after the code request settles');
    assert.equal(await textOf(status), STOPPING_TEXT, 'the status line keeps the stop in progress after the code request settles');
    await expectButtons(actions, ['Close', 'Stop sign-in', 'Submit code'], 'stop out after the code settled');
    releaseCancel();
    await status.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    assert.equal(codeFrames.length, 2, 'the overlapping press sends one more code request');
    await showAccounts(page, faults, SIGNED_IN);
    await state.filter({ hasText: `Signed in as ${LABEL_MARKER} (${DETAIL_MARKER}).` }).waitFor({ timeout: STEP_TIMEOUT_MS });
    assert.equal(cancelFrames.length, 1, 'Stop sign-in sends one cancel request');
    assert.equal(await dialog.locator('#agent-connect-steps').count(), 0, 'the sign-in steps leave once signed in');
    assert.equal(await status.isHidden(), true, 'the status line hides once every press has settled');
    await expectButtons(actions, ['Close'], 'signed in');
    await shootBothSchemes(page, `${shotPrefix}-agent-sign-in-signed-in`);

    const signedInAccounts = [accountWith(SIGNED_IN)];
    const statusUpdate = { type: 'auth/status_update', sessionId: 'harness-acp', account: { email: STATUS_EMAIL_MARKER, plan: STATUS_PLAN_MARKER } };
    faults.stubRequestReply('get-agent-accounts', (_frame, nextSeq) => ({ reply: { type: 'agent-accounts', accounts: signedInAccounts, seq: nextSeq }, push: statusUpdate }));
    await page.evaluate(async (agentLoginsUrl) => {
      const logins = await import(agentLoginsUrl);
      logins.refreshAgentAccounts();
    }, AGENT_LOGINS_URL);
    await faults.whenRequestSettled('get-agent-accounts');
    await page.waitForTimeout(300);
    await expectMarkersAbsent(page, consoleLines, 'after an auth/status_update push');
    assert.equal(await textOf(state), `Signed in as ${LABEL_MARKER} (${DETAIL_MARKER}).`, 'the status text stays the account summary');

    await actions.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
    await expectMarkersAbsent(page, consoleLines, 'after close');
    assert.equal(componentErrors.length, 0, 'the sign-in dialog logs no error');
    return { ok: true, detail: 'signed out, in flight, device code, pasted code refused, stopped to signed in, status update dropped, closed' };
  } catch (error) {
    return { ok: false, detail: withoutMarkers(error instanceof Error ? error.message : String(error)) };
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    faults.clearStubbedReplies();
    faults.clearServerFrameOverrides();
  }
}
