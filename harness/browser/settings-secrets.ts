import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';

const PHONE_MORE_SELECTOR = 'button.phone-nav-item[aria-expanded]';
const PHONE_SETTINGS_MENU_SELECTOR = 'button.phone-nav-menu-item[data-screen="settings"]';
const STEP_TIMEOUT_MS = 10000;
const SETTLE_MS = 300;
const HELD_REPLY_MS = 2000;
const VAULT_TEST_REQUEST = 'secret-source-test';
const DETAIL_MARKER = 'made-up-detail-marker-7f3a';
const FIRST_PROJECT = { project: '/home/made-up/first', approvals: [{ name: 'MADE_UP_ONE', isAllowed: true }, { name: 'MADE_UP_TWO', isAllowed: false }] };
const SECOND_PROJECT = { project: '/home/made-up/second', approvals: [{ name: 'MADE_UP_ONE', isAllowed: true }] };
const AGE_FILE_NAMES = ['MADE_UP_AGE'];
const SIGNING_REQUEST = 'commit-signing';
const GITHUB_SIGNING_KEY_PAGE = 'https://github.com/settings/ssh/new';
const MADE_UP_LOGIN = 'made-up-login';
const MADE_UP_FINGERPRINT = 'SHA256:madeUpFingerprint';
const MADE_UP_PUBLIC_KEY = 'ssh-ed25519 AAAAmadeUpPublicKey made-up';
const MADE_UP_PROBLEM = 'Made-up signing problem.';
const SIGNING_OFF = { state: 'off', fingerprint: null, publicKey: null, login: null, canRegister: false, isSwitchedOff: false, githubState: 'connected', problem: null, identity: null };
const MADE_UP_GITHUB_CONNECTION = { state: 'connected', login: MADE_UP_LOGIN, accounts: [MADE_UP_LOGIN], refreshTokenExpiresAtMs: 4_102_444_800_000, installUrl: 'https://github.com/apps/made-up/installations/new' };
const GITHUB_REQUEST = 'github-connection';
const MADE_UP_DEVICE_CODE = 'MADE-UP1';
const MADE_UP_DEVICE_PAGE = 'https://github.com/login/device';
const FAILED_READ_RETRY_WAIT_MS = 2500;
const RECHECK_WAIT_MS = 12000;

interface SettingsSecretsOptions {
  page: Page;
  faults: ControlFaultController;
  shotPrefix: string;
}

async function openSection(page: Page, sectionId: string): Promise<void> {
  const layout = await page.evaluate(() => document.documentElement.dataset.layout ?? 'desktop');
  if (layout === 'phone') {
    await page.locator(PHONE_MORE_SELECTOR).first().click();
    await page.locator(PHONE_SETTINGS_MENU_SELECTOR).first().click();
  }
  if (layout !== 'phone') await page.locator('#header-tabs button', { hasText: /^Settings$/ }).first().click();
  const backToSections = page.locator('button[data-action="back-to-settings-list"]:visible');
  if (await backToSections.count() > 0) await backToSections.first().click();
  await page.locator(`[data-settings-section="${sectionId}"]`).first().click();
}

async function pushApprovals({ page, faults }: Pick<SettingsSecretsOptions, 'page' | 'faults'>, projects: object[] | null, ageFileNames: readonly string[]): Promise<void> {
  faults.overrideServerFrames('secret-approvals', { projects, ageFileNames });
  await page.evaluate(async (message) => {
    const url = '/state/ingest.ts';
    const { ingestControlMessage } = await import(url) as { ingestControlMessage: (frame: object) => void };
    ingestControlMessage(message);
  }, { type: 'secret-approvals', projects, ageFileNames: [...ageFileNames] });
  await page.waitForTimeout(SETTLE_MS);
}

async function vaultListText(page: Page): Promise<string[]> {
  return page.locator('.vault-list-row').evaluateAll((rows) => rows.map((row) => [row.querySelector('.vault-list-name')?.textContent, row.querySelector('.vault-meta')?.textContent].join(' | ')));
}

async function vaultDetailText(page: Page): Promise<string[]> {
  return page.locator('.vault-detail').evaluate((detail) => [
    detail.querySelector('h2')?.textContent ?? '',
    [...detail.querySelectorAll('.vault-value-row .vault-value-text, .vault-value-row button')].map((node) => node.textContent).join(' | '),
    ...[...detail.querySelectorAll('.vault-access-row')].map((row) => [...row.children].map((cell) => cell.textContent).join(' | ')),
    ...[...detail.querySelectorAll('.ui-empty-state, .vault-detail-foot button')].map((node) => node.textContent ?? ''),
  ].filter((line) => line !== ''));
}

function secretRow(page: Page, name: string): Locator {
  return page.locator('.vault-list-row', { has: page.locator('.vault-list-name', { hasText: new RegExp(`^${name}$`) }) });
}

function accessRow(page: Page, project: string): Locator {
  return page.locator('.vault-detail .vault-access-row', { has: page.locator('.vault-access-path', { hasText: new RegExp(`^${project}$`) }) });
}

async function pickSecret(page: Page, name: string): Promise<void> {
  await secretRow(page, name).click();
  await page.locator('.vault-detail h2', { hasText: new RegExp(`^${name}$`) }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function verifyApprovalStates(options: SettingsSecretsOptions): Promise<void> {
  const { page, shotPrefix } = options;
  const isSourceFirst = await page.evaluate(() => {
    const sourceRow = document.querySelector('.settings-vault-connection');
    const secrets = document.querySelector('.vault-secrets');
    return !!sourceRow && !!secrets && (sourceRow.compareDocumentPosition(secrets) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
  assert.equal(isSourceFirst, true, 'the source row sits above the secrets');
  await pushApprovals(options, null, []);
  assert.equal(await page.locator('.vault-secrets').textContent(), 'Waiting for the server to list secrets.');
  await page.screenshot({ path: `${shotPrefix}--vault-waiting.png` });
  await pushApprovals(options, [], []);
  assert.equal(await page.locator('.vault-secrets').getByText('No secrets yet').isVisible(), true, 'an empty vault says so');
  await page.screenshot({ path: `${shotPrefix}--vault-empty.png` });
  await pushApprovals(options, [FIRST_PROJECT, SECOND_PROJECT], AGE_FILE_NAMES);
  assert.deepEqual(await vaultListText(page), ['MADE_UP_AGE | No project yet', 'MADE_UP_ONE | 2 projects', 'MADE_UP_TWO | 1 denied'], 'each name shows once');
  const hiddenValue = String.fromCharCode(0x2022).repeat(24);
  assert.deepEqual(await vaultDetailText(page), ['MADE_UP_AGE', `${hiddenValue} | Update`, 'No project may read it yet. The first agent that asks shows a card on its session.', 'Remove'], 'the first secret opens by itself');
  await page.screenshot({ path: `${shotPrefix}--vault-names.png` });
  const shiftsByStep: string[] = [];
  const noteShifts = async (step: string, isFiltering = false): Promise<void> => {
    const moves = await page.evaluate(() => { const found = window.harnessLayoutShifts.moves(); window.harnessLayoutShifts.clear(); return found; });
    const unexpectedMoves = isFiltering ? moves.filter((move) => !move.startsWith('button.vault-list-row ')) : moves;
    if (unexpectedMoves.length > 0) shiftsByStep.push(`${step}: ${unexpectedMoves.join(', ')}`);
  };
  await page.evaluate(() => window.harnessLayoutShifts.clear());
  await pickSecret(page, 'MADE_UP_ONE');
  await noteShifts('pick one');
  assert.deepEqual(await vaultDetailText(page), ['MADE_UP_ONE', 'No value saved yet', '/home/made-up/first | Allowed | Revoke', '/home/made-up/second | Allowed | Revoke']);
  await pickSecret(page, 'MADE_UP_TWO');
  await noteShifts('pick two');
  assert.deepEqual(await vaultDetailText(page), ['MADE_UP_TWO', 'No value saved yet', '/home/made-up/first | Denied | Revoke']);
  await page.getByLabel('Filter secrets').fill('one');
  await noteShifts('filter one', true);
  assert.deepEqual(await vaultListText(page), ['MADE_UP_ONE | 2 projects'], 'the filter keeps matching names');
  assert.equal(await page.locator('.vault-detail h2').textContent(), 'MADE_UP_ONE', 'a filtered out pick opens the first match');
  await page.getByLabel('Filter secrets').fill('nothing-matches');
  await noteShifts('filter none', true);
  assert.equal(await page.locator('.vault-list').getByText('No secret matches.').isVisible(), true);
  await page.getByLabel('Filter secrets').fill('');
  await noteShifts('filter cleared', true);
  await pickSecret(page, 'MADE_UP_AGE');
  await noteShifts('pick age');
  assert.deepEqual(shiftsByStep, [], `picking moves nothing, and filtering moves only the list rows: ${shiftsByStep.join('; ')}`);
}

async function setVaultSetting(page: Page, values: Record<string, string>): Promise<void> {
  await page.evaluate(async (changes) => {
    const url = '/settings/settings-panel-state.ts';
    const state = await import(url) as { storedValues: Record<string, unknown>; refreshVisibleRows: () => void };
    Object.assign(state.storedValues, changes);
    state.refreshVisibleRows();
  }, values);
}

async function verifyLookInFollows(page: Page): Promise<void> {
  const original = await page.evaluate(async () => {
    const url = '/settings/settings-panel-state.ts';
    const { storedValues } = await import(url) as { storedValues: Record<string, unknown> };
    return { 'vault.manager': String(storedValues['vault.manager'] ?? 'age'), 'vault.lookIn': String(storedValues['vault.lookIn'] ?? '') };
  });
  await pickSecret(page, 'MADE_UP_ONE');
  await setVaultSetting(page, { 'vault.manager': '1password', 'vault.lookIn': 'Made Up Work' });
  assert.equal(await page.locator('.vault-detail .vault-value-text').textContent(), 'Read from 1Password, vault Made Up Work');
  await setVaultSetting(page, { 'vault.lookIn': 'Made Up Personal' });
  assert.equal(await page.locator('.vault-detail .vault-value-text').textContent(), 'Read from 1Password, vault Made Up Personal', 'a saved Look in reaches the open detail');
  await setVaultSetting(page, original);
}

async function verifyPresses(page: Page, faults: ControlFaultController): Promise<void> {
  const sent: object[] = [];
  const answer = (remaining: Record<string, unknown>) => (frame: Record<string, unknown>, nextSeq: number) => {
    faults.overrideServerFrames('secret-approvals', remaining);
    sent.push({ type: frame.type, project: frame.project, name: frame.name, value: frame.value });
    return { reply: { type: 'session-action-result', id: '', ok: true, appliedSeq: nextSeq }, push: { type: 'secret-approvals', ...remaining } };
  };
  faults.stubRequestReply('secret-revoke', answer({ projects: [FIRST_PROJECT], ageFileNames: AGE_FILE_NAMES }));
  faults.stubRequestReply('age-file-remove', answer({ projects: [FIRST_PROJECT], ageFileNames: [] }));
  await pickSecret(page, 'MADE_UP_ONE');
  await accessRow(page, '/home/made-up/second').getByRole('button', { name: 'Revoke' }).click();
  await accessRow(page, '/home/made-up/second').waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await pickSecret(page, 'MADE_UP_AGE');
  faults.stubRequestReply('age-file-update', (_frame, nextSeq) => ({ reply: { type: 'session-action-result', id: '', ok: false, error: 'MADE_UP_AGE was saved, but these env files still hold the old value: /made-up: EACCES', appliedSeq: nextSeq } }));
  await page.evaluate(() => window.harnessLayoutShifts.clear());
  const updateButton = page.locator('.vault-detail').getByRole('button', { name: 'Update' });
  await updateButton.click();
  const refusedDialog = page.getByRole('dialog', { name: 'Update MADE_UP_AGE' });
  await refusedDialog.getByLabel('New value').fill('made-up-refused-value');
  await refusedDialog.getByRole('button', { name: 'Save' }).click();
  await refusedDialog.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  const refusalNotice = page.locator('#header-error-notice', { hasText: 'Could not update MADE_UP_AGE: MADE_UP_AGE was saved, but these env files still hold the old value' });
  await refusalNotice.waitFor({ timeout: STEP_TIMEOUT_MS });
  await refusalNotice.getByRole('button', { name: 'Dismiss' }).click();
  faults.stubRequestReply('age-file-update', answer({ projects: [FIRST_PROJECT], ageFileNames: AGE_FILE_NAMES }));
  await updateButton.click();
  const updateDialog = page.getByRole('dialog', { name: 'Update MADE_UP_AGE' });
  await updateDialog.getByLabel('New value').fill('   ');
  assert.equal(await updateDialog.getByRole('button', { name: 'Save' }).isDisabled(), true, 'Save waits for a value that is not only spaces');
  await updateDialog.getByLabel('New value').fill('  made-up-rotated-value  ');
  await updateDialog.getByRole('button', { name: 'Save' }).click();
  await updateDialog.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  const updateShifts = await page.evaluate(() => window.harnessLayoutShifts.moves());
  assert.deepEqual(updateShifts, [], `opening, refusing, saving and closing Update moves nothing on the page: ${updateShifts.join('; ')}`);
  const removeButton = page.locator('.vault-detail').getByRole('button', { name: 'Remove' });
  const removeDialog = page.getByRole('dialog', { name: 'Remove MADE_UP_AGE' });
  await removeButton.click();
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await removeDialog.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  assert.equal(await secretRow(page, 'MADE_UP_AGE').count(), 1, 'Cancel keeps the value');
  await removeButton.click();
  await removeDialog.getByRole('button', { name: 'Remove' }).click();
  await secretRow(page, 'MADE_UP_AGE').waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  faults.clearStubbedReplies();
  assert.deepEqual(sent, [
    { type: 'secret-revoke', project: '/home/made-up/second', name: 'MADE_UP_ONE', value: undefined },
    { type: 'age-file-update', project: undefined, name: 'MADE_UP_AGE', value: 'made-up-rotated-value' },
    { type: 'age-file-remove', project: undefined, name: 'MADE_UP_AGE', value: undefined },
  ]);
}

function vaultTest(page: Page): { button: Locator; status: Locator; details: Locator } {
  const slot = page.locator('.settings-vault-connection');
  return {
    button: slot.getByRole('button', { name: 'Test connection' }),
    status: slot.locator('.settings-vault-test-status'),
    details: slot.locator('.settings-vault-test-detail details'),
  };
}

async function statusReads(page: Page, text: string, tone: string): Promise<void> {
  await vaultTest(page).status.filter({ hasText: text }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await vaultTest(page).status.getAttribute('data-tone'), tone, text);
}

async function statusColor(page: Page): Promise<string> {
  return vaultTest(page).status.evaluate((element) => `${getComputedStyle(element).color} ${getComputedStyle(element).fontSize}`);
}

async function markerHolders(page: Page): Promise<string[]> {
  return page.evaluate(async (marker) => {
    const traceUrl = '/trace-store.ts';
    const { traceSnapshot } = await import(traceUrl) as { traceSnapshot: () => unknown };
    const holders: string[] = [];
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ALL);
    for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
      const inAttribute = node instanceof Element && [...node.attributes].some((attribute) => attribute.value.includes(marker));
      const inText = node instanceof Text && node.data.includes(marker);
      if (!inAttribute && !inText) continue;
      const isInDetails = node.parentElement?.closest('.settings-vault-test-detail details pre') !== null;
      holders.push(isInDetails && inText ? 'details' : 'elsewhere on the page');
    }
    if (JSON.stringify(traceSnapshot() ?? null).includes(marker)) holders.push('trace');
    if (JSON.stringify({ ...localStorage, ...sessionStorage }).includes(marker)) holders.push('storage');
    return holders;
  }, DETAIL_MARKER);
}

async function rebuildVaultRow(page: Page): Promise<void> {
  await page.locator('.settings-vault-connection').evaluate((element) => { element.dataset.harnessRow = 'first'; });
  await page.evaluate(async () => {
    const url = '/settings/settings-panel-state.ts';
    const { refreshSettingsStatus } = await import(url) as { refreshSettingsStatus: () => void };
    refreshSettingsStatus();
  });
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await page.locator('.settings-vault-connection[data-harness-row]').count(), 0, 'the status slot was rebuilt');
}

async function verifyVaultTest(page: Page, faults: ControlFaultController, shotPrefix: string): Promise<void> {
  const { button, status, details } = vaultTest(page);
  await button.scrollIntoViewIfNeeded();
  assert.equal(await page.locator('.settings-vault-connection > p').count(), 0, 'the source picker above names the source');
  assert.equal(await status.isVisible(), false, 'no status before the first test');
  let reply: Record<string, unknown> = { ok: true, message: 'Made-up source answered.', detail: '' };
  let requestCount = 0;
  faults.stubRequestReply(VAULT_TEST_REQUEST, () => {
    requestCount += 1;
    return { reply: { type: 'secret-source-test-result', ...reply } };
  });
  faults.setRequestTypeReplyDelayMs(VAULT_TEST_REQUEST, HELD_REPLY_MS);
  await button.click();
  await statusReads(page, 'Checking the Glimmervoid vault.', 'busy');
  assert.equal(await button.isDisabled(), true, 'the button is disabled while a test is in flight');
  await rebuildVaultRow(page);
  await statusReads(page, 'Checking the Glimmervoid vault.', 'busy');
  assert.equal(await button.isDisabled(), true, 'a rebuilt row keeps the button disabled');
  await page.screenshot({ path: `${shotPrefix}--vault-test-busy.png` });
  await statusReads(page, 'Made-up source answered.', 'ok');
  const colors = { ok: await statusColor(page), error: '' };
  assert.equal(await details.count(), 0, 'no details block for an empty detail');
  assert.equal(await button.isDisabled(), false);
  await page.screenshot({ path: `${shotPrefix}--vault-test-ok.png` });
  faults.setRequestTypeReplyDelayMs(VAULT_TEST_REQUEST, 0);
  reply = { ok: false, message: 'Made-up source refused.', detail: DETAIL_MARKER };
  await button.click();
  await statusReads(page, 'Made-up source refused.', 'error');
  colors.error = await statusColor(page);
  assert.deepEqual(await markerHolders(page), ['details']);
  await details.locator('summary').click();
  assert.equal(await details.locator('pre').textContent(), DETAIL_MARKER);
  assert.equal(await details.getAttribute('class').then((name) => name?.includes('settings-vault-test-details')), true);
  await page.screenshot({ path: `${shotPrefix}--vault-test-error.png` });
  await rebuildVaultRow(page);
  await statusReads(page, 'Made-up source refused.', 'error');
  assert.equal(await details.locator('pre').textContent(), DETAIL_MARKER, 'a rebuilt row keeps the detail');
  assert.notEqual(colors.ok, colors.error, 'the tones read apart');
  faults.clearStubbedReplies();
  faults.failRequestType(VAULT_TEST_REQUEST, 'Made-up request failure');
  await button.click();
  await statusReads(page, 'The server sent an unexpected reply.', 'error');
  assert.equal(await details.count(), 0, 'an unexpected reply clears the detail');
  faults.clearFailedRequestTypes();
  assert.equal(requestCount, 2, 'one request per press');
}

async function verifyRowFocus(options: SettingsSecretsOptions): Promise<void> {
  const { page } = options;
  await pushApprovals(options, [FIRST_PROJECT, SECOND_PROJECT], AGE_FILE_NAMES);
  await pickSecret(page, 'MADE_UP_TWO');
  const kept = accessRow(page, '/home/made-up/first').getByRole('button', { name: 'Revoke' });
  await kept.focus();
  await pushApprovals(options, [{ ...FIRST_PROJECT, approvals: FIRST_PROJECT.approvals.slice(1) }], AGE_FILE_NAMES);
  assert.equal(await kept.evaluate((element) => element === document.activeElement), true, 'another secret revoked keeps the focus');
  await pushApprovals(options, [{ ...FIRST_PROJECT, approvals: [{ name: 'MADE_UP_TWO', isAllowed: true }] }], AGE_FILE_NAMES);
  assert.deepEqual(await vaultDetailText(page), ['MADE_UP_TWO', 'No value saved yet', '/home/made-up/first | Allowed | Revoke']);
  assert.equal(await kept.evaluate((element) => element === document.activeElement), true, 'a changed row keeps the focus');
}

function signingArticle(page: Page): Locator {
  return page.locator('article.settings-view-setting', { has: page.locator('h2', { hasText: /^Commit signing$/ }) });
}

interface SigningPicture {
  description: string;
  identity: string | null;
  publicKey: string | null;
  controls: string[];
  withoutGithub: { description: string; publicKey: string | null; controls: string[] } | null;
}

async function signingPicture(page: Page): Promise<SigningPicture> {
  return signingArticle(page).evaluate((article) => {
    const isShown = (element: Element | null): element is HTMLElement => element instanceof HTMLElement && element.offsetParent !== null;
    const text = article.querySelector('.settings-view-setting-text');
    const details = text?.querySelector('details') ?? null;
    const outsideDetails = [...text?.querySelectorAll(':scope > p, :scope > pre') ?? []];
    const lines = outsideDetails.filter((element) => element.tagName === 'P');
    const keyBlock = outsideDetails.find((element) => element.tagName === 'PRE') ?? null;
    const buttonsIn = (root: Element | null) => [...root?.querySelectorAll('button') ?? []].filter((button) => !button.hidden && button.closest('[hidden]') === null).map((button) => button.textContent ?? '');
    const detailsKey = details?.querySelector('pre') ?? null;
    return {
      description: lines[0]?.textContent ?? '',
      identity: lines[1] && !(lines[1] as HTMLElement).hidden ? lines[1].textContent : null,
      publicKey: keyBlock && !(keyBlock as HTMLElement).hidden ? keyBlock.textContent : null,
      controls: buttonsIn(article.querySelector('.settings-view-setting-control')),
      withoutGithub: details !== null && !details.hidden ? { description: details.querySelector('p')?.textContent ?? '', publicKey: detailsKey && !detailsKey.hidden ? detailsKey.textContent : null, controls: buttonsIn(details) } : null,
      isVisible: isShown(article),
    };
  }).then(({ isVisible, ...picture }) => {
    assert.equal(isVisible, true, 'the commit signing section is on screen');
    return picture;
  });
}

function signingStatus(page: Page): Locator {
  return signingArticle(page).locator('.settings-vault-test-status');
}

async function signingStatusReads(page: Page, text: string, tone: string): Promise<void> {
  await signingStatus(page).filter({ hasText: text }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await signingStatus(page).getAttribute('data-tone'), tone, text);
}

async function signingDescriptionReads(page: Page, text: string): Promise<void> {
  await signingArticle(page).locator('.settings-view-setting-text > p', { hasText: text }).first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

async function announceHostReadyChange(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/host-ready/host-ready-changes.ts';
    const { announceHostReadyChanged } = await import(url) as { announceHostReadyChanged: () => void };
    announceHostReadyChanged();
  });
}

async function catchExternalOpens(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const openedUrls: string[] = [];
    Reflect.set(window, '__openedSigningUrls', openedUrls);
    window.open = (url) => {
      openedUrls.push(String(url));
      return null;
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (copied: string) => { Reflect.set(window, '__copiedSigningText', copied); } } });
  });
  await page.route('**/open-external', async (route) => {
    const requested: unknown = JSON.parse(route.request().postData() ?? '{}');
    await page.evaluate((url) => (Reflect.get(window, '__openedSigningUrls') as string[]).push(url), String(Reflect.get(requested as object, 'url')));
    await route.fulfill({ status: 200, body: '{}' });
  });
  return async () => {
    await page.unroute('**/open-external');
    return page.evaluate(() => Reflect.get(window, '__openedSigningUrls') as string[]);
  };
}

async function verifyCommitSigning(options: SettingsSecretsOptions): Promise<void> {
  const { page, faults, shotPrefix } = options;
  const sentActions: string[] = [];
  let signing: Record<string, unknown> = { ...SIGNING_OFF, problem: MADE_UP_PROBLEM, identity: { name: 'Made Up', email: 'made-up@example.invalid' } };
  faults.stubRequestReply('github-connection', () => ({ reply: { type: 'github-connection-result', connection: MADE_UP_GITHUB_CONNECTION } }));
  faults.failRequestType(SIGNING_REQUEST);
  faults.setRequestTypeReplyDelayMs(SIGNING_REQUEST, HELD_REPLY_MS);
  await openSection(page, 'machine-github');
  await signingDescriptionReads(page, 'Reading commit signing.');
  assert.deepEqual((await signingPicture(page)).controls, [], 'no control while the first read is out');
  await signingDescriptionReads(page, 'This host did not answer about commit signing.');
  await signingStatusReads(page, 'The server sent an unexpected reply.', 'error');
  await page.screenshot({ path: `${shotPrefix}--signing-no-answer.png` });
  faults.clearFailedRequestTypes();
  faults.setRequestTypeReplyDelayMs(SIGNING_REQUEST, 0);
  faults.stubRequestReply(SIGNING_REQUEST, (frame) => {
    sentActions.push(String(frame.action));
    return { reply: { type: 'commit-signing-result', status: signing } };
  });
  await announceHostReadyChange(page);
  await signingDescriptionReads(page, 'Off, so commits show as Unverified on GitHub.');
  assert.deepEqual(await signingPicture(page), {
    description: 'Off, so commits show as Unverified on GitHub.',
    identity: 'Sessions with no git identity of their own commit as Made Up <made-up@example.invalid>.',
    publicKey: null,
    controls: ['Set up'],
    withoutGithub: null,
  });
  await signingStatusReads(page, MADE_UP_PROBLEM, 'error');
  await signingArticle(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shotPrefix}--signing-off.png` });

  signing = { ...SIGNING_OFF, state: 'unregistered', fingerprint: MADE_UP_FINGERPRINT, publicKey: MADE_UP_PUBLIC_KEY, canRegister: true };
  faults.setRequestTypeReplyDelayMs(SIGNING_REQUEST, HELD_REPLY_MS);
  await signingArticle(page).getByRole('button', { name: 'Set up' }).click();
  await signingStatusReads(page, 'Setting up commit signing.', 'busy');
  assert.equal(await signingArticle(page).getByRole('button', { name: 'Set up' }).isDisabled(), true, 'Set up is disabled while its request is out');
  await announceHostReadyChange(page);
  await page.waitForTimeout(SETTLE_MS);
  await signingStatusReads(page, 'Setting up commit signing.', 'busy');
  await page.screenshot({ path: `${shotPrefix}--signing-busy.png` });
  await signingDescriptionReads(page, `Key ${MADE_UP_FINGERPRINT} is on this host but not on GitHub yet.`);
  assert.deepEqual((await signingPicture(page)).controls, ['Register on GitHub', 'Remove']);
  assert.equal(await signingStatus(page).isVisible(), false, 'a request that ends with no problem clears the status');
  faults.setRequestTypeReplyDelayMs(SIGNING_REQUEST, 0);

  signing = { ...signing, state: 'registered', login: MADE_UP_LOGIN, canRegister: false, publicKey: null };
  await signingArticle(page).getByRole('button', { name: 'Register on GitHub' }).click();
  await signingDescriptionReads(page, `Commits are signed and show as Verified on GitHub as ${MADE_UP_LOGIN}.`);
  assert.deepEqual((await signingPicture(page)).controls, ['Remove']);
  await page.screenshot({ path: `${shotPrefix}--signing-registered.png` });

  signing = { ...SIGNING_OFF, isSwitchedOff: true };
  await signingArticle(page).getByRole('button', { name: 'Remove' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove the signing key?' });
  await confirm.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(sentActions.includes('remove'), false, 'Remove asks first');
  await confirm.getByRole('button', { name: 'Remove' }).click();
  await signingDescriptionReads(page, 'Off: you removed the signing key, so commits show as Unverified on GitHub.');
  assert.deepEqual((await signingPicture(page)).controls, ['Set up']);

  signing = { ...SIGNING_OFF, state: 'unregistered', fingerprint: MADE_UP_FINGERPRINT, publicKey: MADE_UP_PUBLIC_KEY, githubState: 'unavailable' };
  await announceHostReadyChange(page);
  await signingDescriptionReads(page, `Key ${MADE_UP_FINGERPRINT} is on this host. Add its public key on GitHub as a Signing Key.`);
  assert.deepEqual(await signingPicture(page), {
    description: `Key ${MADE_UP_FINGERPRINT} is on this host. Add its public key on GitHub as a Signing Key.`,
    identity: null,
    publicKey: MADE_UP_PUBLIC_KEY,
    controls: ['Open GitHub', 'Copy public key', 'Remove'],
    withoutGithub: null,
  });
  await page.screenshot({ path: `${shotPrefix}--signing-by-hand.png` });
  const openedUrls = await catchExternalOpens(page);
  await signingArticle(page).locator('.settings-view-setting-control').getByRole('button', { name: 'Copy public key' }).click();
  await signingStatusReads(page, 'Public key copied.', 'ok');
  assert.equal(await page.evaluate(() => Reflect.get(window, '__copiedSigningText')), MADE_UP_PUBLIC_KEY);
  await signingArticle(page).locator('.settings-view-setting-control').getByRole('button', { name: 'Open GitHub' }).click();
  await page.waitForFunction((url) => (Reflect.get(window, '__openedSigningUrls') as string[]).includes(url), GITHUB_SIGNING_KEY_PAGE, { timeout: STEP_TIMEOUT_MS });

  signing = { ...SIGNING_OFF, githubState: 'disconnected' };
  await announceHostReadyChange(page);
  await signingDescriptionReads(page, 'Turns on by itself when you connect GitHub');
  assert.deepEqual(await signingPicture(page), {
    description: 'Turns on by itself when you connect GitHub: a signing key is made here and registered on GitHub, so commits show as Verified.',
    identity: null,
    publicKey: null,
    controls: [],
    withoutGithub: { description: 'Make a signing key on this host and add it on GitHub yourself, as a Signing Key.', publicKey: null, controls: ['Set up'] },
  });

  signing = { ...SIGNING_OFF, state: 'unregistered', fingerprint: MADE_UP_FINGERPRINT, publicKey: MADE_UP_PUBLIC_KEY, githubState: 'disconnected' };
  await announceHostReadyChange(page);
  await signingDescriptionReads(page, `Key ${MADE_UP_FINGERPRINT} is on this host and registers on GitHub by itself when you connect GitHub.`);
  assert.deepEqual(await signingPicture(page), {
    description: `Key ${MADE_UP_FINGERPRINT} is on this host and registers on GitHub by itself when you connect GitHub.`,
    identity: null,
    publicKey: null,
    controls: ['Remove'],
    withoutGithub: { description: 'Add this public key on GitHub yourself, as a Signing Key.', publicKey: MADE_UP_PUBLIC_KEY, controls: ['Open GitHub', 'Copy public key'] },
  });
  await signingArticle(page).locator('details summary').click();
  await signingArticle(page).locator('details').getByRole('button', { name: 'Open GitHub' }).click();
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await openedUrls(), [GITHUB_SIGNING_KEY_PAGE, GITHUB_SIGNING_KEY_PAGE]);
  await page.screenshot({ path: `${shotPrefix}--signing-without-github.png` });
  faults.clearStubbedReplies();
  assert.deepEqual(sentActions.filter((action) => action !== 'read'), ['setup', 'register', 'remove'], 'one request per press, none of them a read');
}

function githubArticle(page: Page): Locator {
  return page.locator('article.settings-view-setting', { has: page.locator('h2', { hasText: /^GitHub$/ }) });
}

async function githubStateReads(page: Page, text: string): Promise<void> {
  await githubArticle(page).locator('p.github-connect-state', { hasText: text }).first().waitFor({ state: 'visible', timeout: RECHECK_WAIT_MS });
}

async function githubControls(page: Page): Promise<string[]> {
  return githubArticle(page).locator('.settings-view-setting-control button').evaluateAll((buttons) => buttons.filter((button) => button.checkVisibility({ visibilityProperty: true })).map((button) => button.textContent ?? ''));
}

async function reservedConnectTakesFocus(page: Page): Promise<boolean> {
  const reservedConnect = githubArticle(page).locator('button.github-connect-reserved');
  await reservedConnect.waitFor({ state: 'attached', timeout: STEP_TIMEOUT_MS });
  return reservedConnect.evaluate((button) => {
    (button as HTMLButtonElement).focus();
    return document.activeElement === button;
  });
}

async function githubStatusReads(page: Page, text: string, tone: string): Promise<void> {
  await githubArticle(page).locator('.settings-view-setting-control .settings-vault-test-status').filter({ hasText: text }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await githubArticle(page).locator('.settings-view-setting-control .settings-vault-test-status').getAttribute('data-tone'), tone);
}

async function verifyGithubPage(options: SettingsSecretsOptions): Promise<void> {
  const { page, faults, shotPrefix } = options;
  const sentActions: string[] = [];
  let connection: Record<string, unknown> | null = null;
  faults.stubRequestReply(SIGNING_REQUEST, () => ({ reply: { type: 'commit-signing-result', status: SIGNING_OFF } }));
  faults.failRequestType(GITHUB_REQUEST);
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, HELD_REPLY_MS);
  await openSection(page, 'machine-vault');
  await openSection(page, 'machine-github');
  await githubStateReads(page, 'Reading the GitHub connection.');
  assert.deepEqual(await githubControls(page), [], 'no control while the first read is out');
  assert.equal(await reservedConnectTakesFocus(page), false, 'the space kept for Connect while reading takes no focus');
  await githubStateReads(page, 'Waiting for this host to answer about GitHub.');
  await page.screenshot({ path: `${shotPrefix}--github-no-answer.png` });
  faults.clearFailedRequestTypes();
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, 0);
  connection = { state: 'unavailable', reason: 'no-app' };
  faults.stubRequestReply(GITHUB_REQUEST, (frame) => {
    sentActions.push(String(frame.action));
    if (frame.action === 'connect' && connection?.state === 'unavailable') return { reply: { type: 'github-connection-result', connection: null } };
    return { reply: { type: 'github-connection-result', connection } };
  });
  await githubStateReads(page, 'GitHub connect is not set up on this host.');
  assert.deepEqual(await githubControls(page), [], 'no App, nothing to press');

  connection = { state: 'disconnected' };
  await announceHostReadyChange(page);
  await githubStateReads(page, 'Not connected. Agents push as you after you connect.');
  assert.deepEqual(await githubControls(page), ['Connect GitHub']);
  await githubArticle(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shotPrefix}--github-disconnected.png` });

  connection = { state: 'awaiting-code', userCode: MADE_UP_DEVICE_CODE, verificationUri: MADE_UP_DEVICE_PAGE, expiresAtMs: Date.now() + 10 * 60_000 };
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, HELD_REPLY_MS);
  await githubArticle(page).getByRole('button', { name: 'Connect GitHub' }).click();
  await githubStatusReads(page, 'Asking GitHub for a code.', 'busy');
  assert.equal(await githubArticle(page).getByRole('button', { name: 'Connect GitHub' }).isDisabled(), true, 'Connect is disabled while its request is out');
  await page.screenshot({ path: `${shotPrefix}--github-busy.png` });
  await githubStateReads(page, 'Waiting for you to approve on GitHub.');
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, 0);
  await githubArticle(page).locator('.github-device-code-value', { hasText: MADE_UP_DEVICE_CODE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await githubArticle(page).getByRole('button', { name: 'Connect GitHub' }).isDisabled(), true, 'Connect waits while a code is out');
  const openedUrls = await catchExternalOpens(page);
  await githubArticle(page).getByRole('button', { name: 'Copy code and open GitHub' }).click();
  await githubArticle(page).locator('.github-device-code-status', { hasText: 'Copied. Paste it on the GitHub page.' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await page.evaluate(() => Reflect.get(window, '__copiedSigningText')), MADE_UP_DEVICE_CODE);
  await page.screenshot({ path: `${shotPrefix}--github-code.png` });

  connection = MADE_UP_GITHUB_CONNECTION;
  await githubStateReads(page, `Connected as ${MADE_UP_LOGIN}.`);
  assert.deepEqual(await githubControls(page), ['Add accounts', 'Disconnect']);
  assert.equal(await githubArticle(page).locator('.github-device-code').isVisible(), false, 'the code leaves once connected');
  await page.screenshot({ path: `${shotPrefix}--github-connected.png` });
  await githubArticle(page).getByRole('button', { name: 'Add accounts' }).click();
  await page.waitForTimeout(SETTLE_MS);
  assert.deepEqual(await openedUrls(), [MADE_UP_DEVICE_PAGE, MADE_UP_GITHUB_CONNECTION.installUrl]);

  connection = { state: 'disconnected' };
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, HELD_REPLY_MS);
  await githubArticle(page).getByRole('button', { name: 'Disconnect' }).click();
  await githubStatusReads(page, 'Disconnecting.', 'busy');
  await githubStateReads(page, 'Not connected. Agents push as you after you connect.');
  faults.setRequestTypeReplyDelayMs(GITHUB_REQUEST, 0);

  connection = { state: 'unavailable', reason: 'device-flow-off' };
  await announceHostReadyChange(page);
  await githubStateReads(page, 'GitHub connect is off: the Glimmervoid App does not allow device sign-in yet.');
  await githubArticle(page).getByRole('button', { name: 'Connect GitHub' }).click();
  await githubStatusReads(page, 'GitHub did not start a sign-in. The server log names why.', 'error');
  await page.screenshot({ path: `${shotPrefix}--github-failed.png` });
  faults.clearStubbedReplies();
  assert.deepEqual(sentActions.filter((action) => action !== 'read'), ['connect', 'disconnect', 'connect'], 'one request per press, none of them a read');
}

function hostReadyGithubRow(page: Page): Locator {
  return page.locator('.host-ready-row', { has: page.locator('.github-connect-stacked') });
}

async function countGithubSendsWhile(faults: ControlFaultController, page: Page, act: () => Promise<void>): Promise<number> {
  faults.startCountingClientFrames();
  await act();
  await page.waitForTimeout(SETTLE_MS * 3);
  return faults.stopCountingClientFrames().filter((frameType) => frameType === GITHUB_REQUEST).length;
}

async function verifyHostReadyConnect(options: SettingsSecretsOptions): Promise<void> {
  const { page, faults, shotPrefix } = options;
  let connection: Record<string, unknown> = { state: 'unavailable', reason: 'device-flow-off' };
  const hostReady = { rows: [
    { id: 'github', state: 'needs-action', text: 'Made-up GitHub row.', fix: 'connect-github' },
    { id: 'commit-signing', state: 'needs-action', text: 'Made-up signing row.', fix: 'set-up-signing' },
  ] };
  faults.stubRequestReply('host-ready', () => ({ reply: { type: 'host-ready-result', hostReady } }));
  faults.stubRequestReply(SIGNING_REQUEST, () => ({ reply: { type: 'commit-signing-result', status: SIGNING_OFF } }));
  faults.stubRequestReply(GITHUB_REQUEST, () => ({ reply: { type: 'github-connection-result', connection } }));
  for (const visit of ['first', 'second']) {
    await openSection(page, 'machine-github');
    await openSection(page, 'machine-home');
    await page.locator('[data-action="host-ready-connect-github"]').first().click();
    await hostReadyGithubRow(page).locator('.github-connect-stacked-status', { hasText: 'GitHub connect is off' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await hostReadyGithubRow(page).count(), 1, `one in-place section on the ${visit} visit`);
  }
  await page.screenshot({ path: `${shotPrefix}--host-ready-connect.png` });
  const redrawSends = await countGithubSendsWhile(faults, page, async () => {
    for (let redraw = 0; redraw < 2; redraw += 1) {
      await page.locator('[data-action="host-ready-set-up-signing"]').first().click();
      await page.locator('[data-action="host-ready-set-up-signing"]:not([disabled])').first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    }
  });
  assert.equal(redrawSends, 0, 'a redraw of the rows asks GitHub nothing');
  connection = { state: 'disconnected' };
  const changeSends = await countGithubSendsWhile(faults, page, () => announceHostReadyChange(page));
  assert.equal(changeSends, 1, 'one host-ready change reads GitHub once, not once per section ever built');
  await hostReadyGithubRow(page).locator('.github-connect-stacked-status', { hasText: 'Not connected.' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  faults.clearStubbedReplies();
}

async function mountLooseGithubSection(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/secrets/github-connect.ts';
    const { buildGithubConnectSection } = await import(url) as { buildGithubConnectSection: (options: object) => HTMLElement };
    const looseSection = buildGithubConnectSection({ layout: 'stacked' });
    looseSection.dataset.looseGithubSection = 'true';
    document.body.append(looseSection);
    Reflect.set(window, '__looseGithubSection', looseSection);
  });
}

async function detachLooseGithubSection(page: Page): Promise<void> {
  await page.evaluate(() => { (Reflect.get(window, '__looseGithubSection') as HTMLElement).remove(); });
}

async function reattachLooseGithubSection(page: Page): Promise<void> {
  await page.evaluate(() => { document.body.append(Reflect.get(window, '__looseGithubSection') as HTMLElement); });
}

async function verifyDetachedSection(options: SettingsSecretsOptions): Promise<void> {
  const { page, faults } = options;
  await openSection(page, 'machine-vault');
  faults.stubRequestReply(GITHUB_REQUEST, () => ({ reply: { type: 'github-connection-result', connection: MADE_UP_GITHUB_CONNECTION } }));
  await mountLooseGithubSection(page);
  await page.locator('[data-loose-github-section] .github-connect-stacked-status', { hasText: `Connected as ${MADE_UP_LOGIN}.` }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const detachedSends = await countGithubSendsWhile(faults, page, async () => {
    await detachLooseGithubSection(page);
    await announceHostReadyChange(page);
  });
  assert.equal(detachedSends, 0, 'a detached section asks GitHub nothing');
  await reattachLooseGithubSection(page);
  const reattachedSends = await countGithubSendsWhile(faults, page, () => announceHostReadyChange(page));
  assert.equal(reattachedSends, 1, 'a section put back after a detach still reads on a host-ready change');
  await detachLooseGithubSection(page);

  faults.failRequestType(GITHUB_REQUEST);
  await mountLooseGithubSection(page);
  await page.waitForTimeout(SETTLE_MS);
  await detachLooseGithubSection(page);
  await page.waitForTimeout(FAILED_READ_RETRY_WAIT_MS);
  await reattachLooseGithubSection(page);
  faults.clearFailedRequestTypes();
  await page.locator('[data-loose-github-section] .github-connect-stacked-status', { hasText: `Connected as ${MADE_UP_LOGIN}.` }).waitFor({ state: 'visible', timeout: RECHECK_WAIT_MS });
  await detachLooseGithubSection(page);
  faults.clearStubbedReplies();
}

async function verifyReadTokenMoved(page: Page): Promise<void> {
  const tokenRow = page.locator('article.settings-view-setting', { has: page.locator('h2', { hasText: /^GitHub read token$/ }) });
  await openSection(page, 'machine-vault');
  await page.locator('.vault-secrets').waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await tokenRow.count(), 0, 'the Vault page no longer holds the GitHub read token');
  const oldTokenLink = new URL('#settings/machine-vault/github-read-token', page.url()).href;
  await page.goto(oldTokenLink, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await tokenRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await githubArticle(page).isVisible(), true, 'an old Vault link to the token opens the GitHub page');
}

export async function verifySettingsSecrets(options: SettingsSecretsOptions): Promise<string> {
  const { page, faults, shotPrefix } = options;
  const consoleLines: string[] = [];
  const recordConsole = (message: ConsoleMessage): void => { consoleLines.push(message.text()); };
  page.on('console', recordConsole);
  await openSection(page, 'machine-vault');
  await page.locator('.settings-vault-connection').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await verifyApprovalStates(options);
  await verifyLookInFollows(page);
  await verifyPresses(page, faults);
  await verifyVaultTest(page, faults, shotPrefix);
  await verifyRowFocus(options);
  await verifyCommitSigning(options);
  await verifyGithubPage(options);
  await verifyHostReadyConnect(options);
  await verifyDetachedSection(options);
  await verifyReadTokenMoved(page);
  assert.equal(consoleLines.some((line) => line.includes(DETAIL_MARKER)), false, 'the detail never reaches the console');
  faults.clearServerFrameOverrides();
  page.off('console', recordConsole);
  return 'the vault page, its test, commit signing and the GitHub connection';
}
