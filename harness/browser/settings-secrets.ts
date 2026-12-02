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

async function vaultPageText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const intro = [...document.querySelectorAll('p.settings-view-section-description')].find((line) => line.textContent?.startsWith('Secrets agents may read'));
    const stack = intro?.parentElement;
    return [...stack?.children ?? []].slice(1).map((child) => [...child.querySelectorAll('h2, p, button')].map((node) => node.textContent).join(' | ') || (child.textContent ?? ''));
  });
}

function approvalRow(page: Page, title: string, index = 0): Locator {
  return page.locator('.settings-view-stack article', { has: page.locator('h2', { hasText: new RegExp(`^${title}$`) }) }).nth(index);
}

async function verifyApprovalStates(options: SettingsSecretsOptions): Promise<void> {
  const { page, shotPrefix } = options;
  await pushApprovals(options, null, []);
  assert.deepEqual(await vaultPageText(page), ['Waiting for the server to list approvals.']);
  await page.screenshot({ path: `${shotPrefix}--vault-waiting.png` });
  await pushApprovals(options, [], []);
  assert.deepEqual(await vaultPageText(page), ['No approvals yet. An agent that runs glimmervoid need asks on its session card first.']);
  await pushApprovals(options, [], AGE_FILE_NAMES);
  assert.equal((await vaultPageText(page)).at(-1), 'MADE_UP_AGE | Saved in the age file | Remove', 'the age file group shows with no approvals');
  await page.screenshot({ path: `${shotPrefix}--vault-empty.png` });
  await pushApprovals(options, [FIRST_PROJECT, SECOND_PROJECT], AGE_FILE_NAMES);
  assert.deepEqual(await vaultPageText(page), [
    '/home/made-up/first',
    'MADE_UP_ONE | Always allowed | Revoke',
    'MADE_UP_TWO | Denied | Revoke',
    '/home/made-up/second',
    'MADE_UP_ONE | Always allowed | Revoke',
    'Age file',
    'Names whose values Glimmervoid keeps encrypted in the age file on this machine. Removing one deletes its value; an agent that asks again gets a field on its card to type a new one.',
    'MADE_UP_AGE | Saved in the age file | Remove',
  ]);
  await approvalRow(page, 'MADE_UP_AGE').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shotPrefix}--vault-names.png` });
}

async function verifyPresses(page: Page, faults: ControlFaultController): Promise<void> {
  const sent: object[] = [];
  const answer = (remaining: Record<string, unknown>) => (frame: Record<string, unknown>, nextSeq: number) => {
    faults.overrideServerFrames('secret-approvals', remaining);
    sent.push({ type: frame.type, project: frame.project, name: frame.name });
    return { reply: { type: 'session-action-result', id: '', ok: true, appliedSeq: nextSeq }, push: { type: 'secret-approvals', ...remaining } };
  };
  faults.stubRequestReply('secret-revoke', answer({ projects: [FIRST_PROJECT], ageFileNames: AGE_FILE_NAMES }));
  faults.stubRequestReply('age-file-remove', answer({ projects: [FIRST_PROJECT], ageFileNames: [] }));
  await approvalRow(page, 'MADE_UP_ONE', 1).getByRole('button', { name: 'Revoke' }).click();
  await approvalRow(page, 'MADE_UP_ONE', 1).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await approvalRow(page, 'MADE_UP_AGE').getByRole('button', { name: 'Remove' }).click();
  await approvalRow(page, 'MADE_UP_AGE').waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(SETTLE_MS);
  faults.clearStubbedReplies();
  assert.deepEqual(sent, [
    { type: 'secret-revoke', project: '/home/made-up/second', name: 'MADE_UP_ONE' },
    { type: 'age-file-remove', project: undefined, name: 'MADE_UP_AGE' },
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
  assert.equal(await page.locator('.settings-vault-connection > p').textContent(), 'Source: Age file');
  assert.equal(await status.isVisible(), false, 'no status before the first test');
  let reply: Record<string, unknown> = { ok: true, message: 'Made-up source answered.', detail: '' };
  let requestCount = 0;
  faults.stubRequestReply(VAULT_TEST_REQUEST, () => {
    requestCount += 1;
    return { reply: { type: 'secret-source-test-result', ...reply } };
  });
  faults.setRequestTypeReplyDelayMs(VAULT_TEST_REQUEST, HELD_REPLY_MS);
  await button.click();
  await statusReads(page, 'Checking the age file.', 'busy');
  assert.equal(await button.isDisabled(), true, 'the button is disabled while a test is in flight');
  await rebuildVaultRow(page);
  await statusReads(page, 'Checking the age file.', 'busy');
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
  const kept = approvalRow(page, 'MADE_UP_TWO').getByRole('button', { name: 'Revoke' });
  await kept.focus();
  await pushApprovals(options, [{ ...FIRST_PROJECT, approvals: FIRST_PROJECT.approvals.slice(1) }], AGE_FILE_NAMES);
  assert.equal(await kept.evaluate((element) => element === document.activeElement), true, 'another row revoked keeps the focus');
  await pushApprovals(options, [{ ...FIRST_PROJECT, approvals: [{ name: 'MADE_UP_TWO', isAllowed: true }] }], AGE_FILE_NAMES);
  assert.equal((await vaultPageText(page))[1], 'MADE_UP_TWO | Always allowed | Revoke');
  assert.equal(await kept.evaluate((element) => element === document.activeElement), true, 'a changed row keeps the focus');
}

export async function verifySettingsSecrets(options: SettingsSecretsOptions): Promise<string> {
  const { page, faults, shotPrefix } = options;
  const consoleLines: string[] = [];
  const recordConsole = (message: ConsoleMessage): void => { consoleLines.push(message.text()); };
  page.on('console', recordConsole);
  await openSection(page, 'machine-vault');
  await page.locator('.settings-vault-connection').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await verifyApprovalStates(options);
  await verifyPresses(page, faults);
  await verifyVaultTest(page, faults, shotPrefix);
  await verifyRowFocus(options);
  assert.equal(consoleLines.some((line) => line.includes(DETAIL_MARKER)), false, 'the detail never reaches the console');
  faults.clearServerFrameOverrides();
  page.off('console', recordConsole);
  return 'the vault page and its test';
}
