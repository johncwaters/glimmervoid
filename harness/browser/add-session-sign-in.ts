import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';
import { expectFocusInside } from './focus-checks.ts';
import { expectNoLateShift } from './layout-shift.ts';
import { catchExternalOpens } from './settings-secrets.ts';

const STEP_TIMEOUT_MS = 20_000;
const SETTINGS_COLLECTION_URL = '/state/collections/settings.ts';
const DEFINE_COLLECTION_URL = '/state/define-collection.ts';
const SIGN_IN_PAGE = 'https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback%2Fpi&code_challenge=harness';
const NEXT_SIGN_IN_PAGE = `${SIGN_IN_PAGE}-again`;
const PASTED_ADDRESS = 'http://127.0.0.1:53682/callback/pi?code=harness-code';
const FAILURE_TEXT = 'OpenRouter did not accept that address. Sign in again and paste the whole address the new page ends on.';
const LISTING_FAILURE_TEXT = 'harness list failure';
const REFUSED_TEXT = 'refused by the harness';
const START_LABEL = 'Sign in with OpenRouter';
const WAITING_HEADING = 'Finish on the OpenRouter page';
const BOX = '#add-session-pick[data-slot="sign-in"]';
const PI_TARGET = { agent: 'pi', accountId: null };

type Frame = Record<string, unknown>;

interface MachineLogin {
  state: 'signed-in' | 'signed-out' | 'connecting' | 'failed';
  verificationUrl?: string | null;
  needsPastedCode?: boolean;
  reason?: string | null;
}

export interface AddSessionSignInOptions {
  page: Page;
  dialog: Locator;
  faults: ControlFaultController;
  openPicker: () => Promise<void>;
  closePicker: () => Promise<void>;
  shotPrefix: string;
}

type SignInScreen = Awaited<ReturnType<typeof openSignInScreen>>;

async function readSettings(page: Page): Promise<Frame> {
  return page.evaluate(async (settingsUrl) => {
    const { settingsPayloadSnapshot } = await import(settingsUrl) as { settingsPayloadSnapshot: () => object };
    const copiedSettings: unknown = JSON.parse(JSON.stringify(settingsPayloadSnapshot()));
    return copiedSettings as Record<string, unknown>;
  }, SETTINGS_COLLECTION_URL);
}

function withoutPiModels(settings: Frame, error: string | null): Frame {
  const catalog = settings.agentModels as { agents: Frame[] };
  return { ...settings, agentModels: { ...catalog, agents: catalog.agents.map((entry) => (entry.agent === 'pi' ? { ...entry, models: [], error } : entry)) } };
}

function recordRequests(faults: ControlFaultController, requestType: string): Frame[] {
  const frames: Frame[] = [];
  faults.stubRequestReply(requestType, (frame, nextSeq) => {
    frames.push(frame);
    return { reply: { type: 'agent-accounts-result', ok: true, appliedSeq: nextSeq }, push: { type: 'hooks-updated', count: 0 } };
  });
  return frames;
}

function targetsOf(frames: readonly Frame[]): Frame[] {
  return frames.map(({ agent, accountId }) => ({ agent, accountId }));
}

function createServerState(page: Page, faults: ControlFaultController) {
  const show = async (type: 'agent-accounts' | 'settings', fields: Frame): Promise<void> => {
    faults.overrideServerFrames(type, fields);
    await page.evaluate(async ({ moduleUrl, message }) => {
      const { applyCollectionServerMessage } = await import(moduleUrl) as { applyCollectionServerMessage: (type: string, message: object) => void };
      applyCollectionServerMessage(message.type, message);
    }, { moduleUrl: DEFINE_COLLECTION_URL, message: { ...fields, type } });
  };
  return {
    showSettings: (settings: Frame) => show('settings', { settings }),
    showLogin: ({ state, verificationUrl = null, needsPastedCode = false, reason = null }: MachineLogin) => show('agent-accounts', {
      accounts: [{ ...PI_TARGET, label: 'Personal', plan: null, usedBy: [], lanes: [], isDefault: true, isPending: false, detail: null, login: { state, verificationUrl, userCode: null, needsPastedCode, reason } }],
    }),
  };
}

async function openSignInScreen({ page, dialog, faults, openPicker, shotPrefix }: AddSessionSignInOptions) {
  const pick = dialog.locator('#add-session-pick');
  const box = dialog.locator(BOX);
  const settings = await readSettings(page);
  const server = createServerState(page, faults);
  await server.showLogin({ state: 'signed-out' });
  await server.showSettings(withoutPiModels(settings, null));
  await openPicker();
  if (await pick.getAttribute('data-slot') !== 'agent') await dialog.locator('.add-session-word[data-slot="agent"]').click();
  await dialog.locator('#add-session-pick[data-slot="agent"]').waitFor({ timeout: STEP_TIMEOUT_MS });
  await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  const pickBounds = await pick.boundingBox();
  const isPhoneLayout = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  return {
    ...server,
    page,
    dialog,
    faults,
    settings,
    pick,
    box,
    button: (name: string) => box.getByRole('button', { name, exact: true }),
    heading: box.locator('h3'),
    status: box.locator('.add-session-sign-in-status'),
    modelWord: dialog.locator('.add-session-word[data-slot="model"]'),
    shoot: (name: string) => page.screenshot({ path: `${shotPrefix}-add-session-${name}.png` }),
    expectSameBox: async (stage: string) => assert.deepEqual(await pick.boundingBox(), pickBounds, `${stage}: the box keeps its place and size`),
    expectDesktopFocus: async (target: Locator, message: string) => { if (!isPhoneLayout) await expectFocusInside(target, message); },
  };
}

async function verifySignedOut({ dialog, pick, box, button, heading, modelWord, shoot, expectSameBox, expectDesktopFocus }: SignInScreen): Promise<void> {
  await pick.locator('[role="option"][data-key="pi"]').click();
  await box.waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await heading.textContent(), 'Sign in to pick a model');
  assert.match((await box.textContent()) ?? '', /OpenRouter account/, 'the box names OpenRouter');
  assert.equal((await modelWord.textContent())?.trim(), 'no model yet');
  assert.equal(await dialog.locator('.add-session-pick .add-session-find').isVisible(), false, 'nothing to search shows before there are models');
  await expectDesktopFocus(button(START_LABEL), 'the sign-in button takes the focus');
  await expectSameBox('signed out');
  await shoot('signed-out');
}

async function verifyNotNow({ dialog, box, button, modelWord, shoot }: SignInScreen): Promise<void> {
  await button('Not now').click();
  await dialog.locator('#add-session-pick[data-slot="project"]').waitFor({ timeout: STEP_TIMEOUT_MS });
  await dialog.locator('#add-session-sign-in').filter({ hasText: 'pi has no OpenRouter models' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await dialog.locator('.add-session-message').evaluate((space) => space.scrollHeight <= space.clientHeight), true, 'the whole note shows without scrolling');
  await shoot('not-now');
  await modelWord.click();
  await box.waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function verifyWaiting({ page, faults, box, button, heading, showLogin, shoot, expectSameBox }: SignInScreen): Promise<void> {
  const signInFrames = recordRequests(faults, 'agent-account-sign-in');
  await showLogin({ state: 'connecting', verificationUrl: SIGN_IN_PAGE, needsPastedCode: true });
  await heading.filter({ hasText: WAITING_HEADING }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showLogin({ state: 'signed-out' });
  await button(START_LABEL).waitFor({ timeout: STEP_TIMEOUT_MS });

  await button(START_LABEL).dblclick({ delay: 40 });
  await faults.whenRequestSettled('agent-account-sign-in');
  await showLogin({ state: 'connecting' });
  await heading.filter({ hasText: WAITING_HEADING }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await button('Open the page').isDisabled(), true, 'the page button waits for its address');
  await expectNoLateShift(page, 'the page address arriving', {
    act: async () => {},
    release: () => showLogin({ state: 'connecting', verificationUrl: SIGN_IN_PAGE, needsPastedCode: true }),
    selector: `${BOX} a`,
    text: 'Open the page',
  });
  assert.equal(await box.getByRole('link', { name: 'Open the page', exact: true }).getAttribute('href'), SIGN_IN_PAGE);
  assert.deepEqual(targetsOf(signInFrames), [PI_TARGET], 'a double-click asks for one sign-in');
  await expectSameBox('waiting');
  await shoot('waiting');
}

async function verifyPastedAddress({ faults, box, button }: SignInScreen): Promise<void> {
  const codeFrames = recordRequests(faults, 'agent-account-code');
  const pasteField = box.getByRole('textbox');
  const [fieldBounds, sendBounds, boxBounds] = await Promise.all([pasteField.boundingBox(), button('Send').boundingBox(), box.locator('.add-session-sign-in').boundingBox()]);
  assert.ok(fieldBounds && sendBounds && boxBounds, 'the paste field, its button and the box are drawn');
  assert.deepEqual([sendBounds.y, sendBounds.height], [fieldBounds.y, fieldBounds.height], 'Send lines up with the paste field at the same height');
  assert.ok(fieldBounds.y + fieldBounds.height <= boxBounds.y + boxBounds.height, 'the paste field shows without scrolling the box');
  await pasteField.press('Enter');
  assert.equal(await button('Send').isDisabled(), true, 'an empty address cannot be sent');
  await pasteField.fill(PASTED_ADDRESS);
  await pasteField.press('Enter');
  await faults.whenRequestSettled('agent-account-code');
  assert.deepEqual(codeFrames.map(({ agent, accountId, code }) => ({ agent, accountId, code })), [{ ...PI_TARGET, code: PASTED_ADDRESS }], 'Enter sends the pasted address once and an empty field sends nothing');
  assert.equal(await pasteField.inputValue(), '', 'the field empties once the address is sent');
}

async function verifyFailureAndStop({ faults, button, status, showLogin, shoot, expectSameBox, expectDesktopFocus }: SignInScreen): Promise<void> {
  const signInFrames = recordRequests(faults, 'agent-account-sign-in');
  const cancelFrames = recordRequests(faults, 'agent-account-cancel');
  await showLogin({ state: 'failed', reason: FAILURE_TEXT });
  await status.filter({ hasText: FAILURE_TEXT }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await expectDesktopFocus(button(START_LABEL), 'a failed sign-in puts the focus back on the sign-in button');
  await expectSameBox('failed');
  await shoot('failed');

  await button(START_LABEL).click();
  await showLogin({ state: 'connecting', verificationUrl: NEXT_SIGN_IN_PAGE, needsPastedCode: true });
  await button('Stop').click();
  await showLogin({ state: 'signed-out' });
  await status.filter({ hasText: 'The sign-in was stopped.' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(targetsOf(cancelFrames), [PI_TARGET], 'Stop asks once');
  assert.deepEqual(targetsOf(signInFrames), [PI_TARGET], 'a failed sign-in can be started again');
  await expectSameBox('stopped');

  faults.stubRequestReply('agent-account-sign-in', (_frame, nextSeq) => ({ reply: { type: 'agent-accounts-result', ok: false, error: REFUSED_TEXT, appliedSeq: nextSeq }, push: { type: 'hooks-updated', count: 0 } }));
  await button(START_LABEL).click();
  await status.filter({ hasText: REFUSED_TEXT }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await expectSameBox('refused');
}

async function verifyModelsArrive({ dialog, settings, heading, status, showLogin, showSettings, shoot, expectSameBox, expectDesktopFocus }: SignInScreen): Promise<void> {
  await showLogin({ state: 'signed-in' });
  await heading.filter({ hasText: 'Signed in' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showSettings(withoutPiModels(settings, LISTING_FAILURE_TEXT));
  await status.filter({ hasText: `pi could not list its models: ${LISTING_FAILURE_TEXT}` }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await expectSameBox('signed in');
  await showSettings(settings);
  await dialog.locator('#add-session-pick[data-slot="model"]').waitFor({ timeout: STEP_TIMEOUT_MS });
  await expectDesktopFocus(dialog.locator('.add-session-pick .add-session-find'), 'the find field takes the focus once the models show');
  await expectSameBox('models listed');
  await shoot('models');
}

export async function verifyAddSessionSignIn(options: AddSessionSignInOptions): Promise<void> {
  const openedPages = await catchExternalOpens(options.page);
  const screen = await openSignInScreen(options);
  await verifySignedOut(screen);
  await verifyNotNow(screen);
  await verifyWaiting(screen);
  await verifyPastedAddress(screen);
  await verifyFailureAndStop(screen);
  await verifyModelsArrive(screen);
  assert.deepEqual(await openedPages(), [SIGN_IN_PAGE, NEXT_SIGN_IN_PAGE], 'each own press opens its page once, and a sign-in started elsewhere opens none');
  options.faults.clearStubbedReplies();
  options.faults.clearServerFrameOverrides();
  await options.closePicker();
}
