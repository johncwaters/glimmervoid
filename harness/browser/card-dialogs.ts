import type { Page } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { ServerMessage } from '../../shared/contracts/control-messages.ts';
import type { ControlFaultController } from './continuity.ts';

export type CardDialogName = 'resume' | 'workspace-repos' | 'select-sheet';

const CARD_DIALOG_SETTLE_MS = 600;
const FROZEN_MOTION_STYLE = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }';

const OPENED_SELECTOR_BY_DIALOG: Record<CardDialogName, string> = {
  'resume': '.resume-dialog .resume-item',
  'workspace-repos': '.dialog-workspace-list label',
  'select-sheet': '.terminal-select-sheet',
};

const LIVE_SETTLED_SELECTOR_BY_DIALOG: Record<CardDialogName, string> = {
  'resume': '.resume-dialog .ui-empty-state:not(:text("Loading")), .resume-dialog .resume-item',
  'workspace-repos': '.ui-error-line:has-text("This session is not a workspace")',
  'select-sheet': '.terminal-select-sheet',
};
const CLOSED_SELECTOR_BY_DIALOG: Record<CardDialogName, string> = {
  'resume': '.resume-dialog',
  'workspace-repos': '.dialog-workspace-list',
  'select-sheet': '.terminal-select-sheet',
};

const MODULE_URLS_BY_DIALOG: Record<CardDialogName, string[]> = {
  'resume': ['/session-card/ResumeDialog.tsx', '/session-card/resume-dialog.ts'],
  'workspace-repos': ['/session-card/WorkspaceReposDialog.tsx', '/session-card/workspace-repos-dialog.ts'],
  'select-sheet': ['/session-card/SelectSheet.tsx', '/session-card/select-sheet.ts'],
};
const CARD_REGISTRY_MODULE_URL = '/session-card/card-registry.ts';
const HOUR_MS = 3_600_000;

const SCHEMA_CHECK_REQUEST_ID = 'card-dialogs-stub';

function schemaCheckedReply(reply: Record<string, unknown>): Record<string, unknown> {
  const parsed = ServerMessage.safeParse({ ...reply, requestId: SCHEMA_CHECK_REQUEST_ID });
  if (!parsed.success) throw new Error(`card-dialogs stub ${String(reply.type)} does not match the reply schema: ${parsed.error.message}`);
  return reply;
}

function stubCardDialogReplies(faults: ControlFaultController, sessionId: string): void {
  const nowMs = Date.now();
  const membershipReply = schemaCheckedReply({ type: 'workspace-repos', id: sessionId, ok: true, repos: ['/repos/alpha/app', '/repos/alpha/api'], error: null });
  const scanReply = schemaCheckedReply({ type: 'repo-roots-scanned', directories: [{ root: '/repos/alpha', projects: [{ name: 'app', path: '/repos/alpha/app' }, { name: 'api', path: '/repos/alpha/api' }, { name: 'docs', path: '/repos/alpha/docs' }] }] });
  const conversationsReply = schemaCheckedReply({
    type: 'conversations', id: sessionId, current: 'conversation-now',
    conversations: [
      { id: 'conversation-now', title: 'Current work', cwd: '/repos/alpha/app', worktreePath: '/repos/alpha/app', worktreeName: 'app', gitBranch: 'refs/heads/main', mtime: nowMs - HOUR_MS },
      { id: 'conversation-earlier', title: 'Fix the login redirect', cwd: '/repos/alpha/app', worktreePath: '/repos/alpha/app-login', worktreeName: 'app-login', gitBranch: 'refs/heads/login-redirect', mtime: nowMs - 3 * HOUR_MS },
      { id: 'conversation-oldest', title: 'Draft the release notes', cwd: '/repos/alpha/app', worktreePath: '/repos/alpha/app', worktreeName: 'app', gitBranch: null, mtime: nowMs - 26 * HOUR_MS },
    ],
  });
  faults.stubRequestReply('get-workspace-repos', () => ({ reply: membershipReply }));
  faults.stubRequestReply('scan-repo-roots', () => ({ reply: scanReply }));
  faults.stubRequestReply('list-conversations', () => ({ reply: conversationsReply }));
}

async function assertKeyHintLeadsActions(page: Page): Promise<void> {
  const actionsOrder = await page.locator('.resume-dialog .dialog-actions').first().evaluate((actions) => [...actions.children].map((child) => child.classList.contains('resume-key-hint') ? 'hint' : (child.textContent ?? '').trim()));
  if (actionsOrder[0] !== 'hint' || actionsOrder[1] !== 'Cancel') throw new Error(`resume dialog actions row should start with the key hint then Cancel, got ${JSON.stringify(actionsOrder)}`);
}

export async function openCardDialog(page: Page, faults: ControlFaultController, sessionId: string, dialogName: CardDialogName, isLive: boolean): Promise<string> {
  if (!isLive) stubCardDialogReplies(faults, sessionId);
  await page.addStyleTag({ content: FROZEN_MOTION_STYLE });
  await page.evaluate(async ({ id, name, moduleUrls, registryUrl }) => {
    const importFirst = async (urls: string[]): Promise<unknown> => {
      for (const url of urls.slice(0, -1)) {
        const loaded = await import(url).catch(() => null);
        if (loaded) return loaded;
      }
      return import(urls.at(-1) ?? '');
    };
    if (name === 'resume') {
      const resumeDialog = await importFirst(moduleUrls) as { openRestartDialog: (sessionId: string, options: { readState: () => string; canListEarlier: boolean }) => void };
      resumeDialog.openRestartDialog(id, { readState: () => 'IDLE', canListEarlier: true });
      return;
    }
    if (name === 'workspace-repos') {
      const reposDialog = await importFirst(moduleUrls) as { openWorkspaceReposDialog: (sessionId: string) => void };
      reposDialog.openWorkspaceReposDialog(id);
      return;
    }
    const registry = await import(registryUrl) as { sessionUIs: Map<string, unknown> };
    const selectSheet = await importFirst(moduleUrls) as { openSelectSheet: (ui: unknown) => void };
    selectSheet.openSelectSheet(registry.sessionUIs.get(id));
  }, { id: sessionId, name: dialogName, moduleUrls: MODULE_URLS_BY_DIALOG[dialogName], registryUrl: CARD_REGISTRY_MODULE_URL });
  const settledSelector = isLive ? LIVE_SETTLED_SELECTOR_BY_DIALOG[dialogName] : OPENED_SELECTOR_BY_DIALOG[dialogName];
  await page.locator(settledSelector).first().waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(CARD_DIALOG_SETTLE_MS);
  if (dialogName === 'resume') await assertKeyHintLeadsActions(page);
  return `${dialogName} open${isLive ? ' on the real server' : ''}`;
}

export async function closeCardDialog(page: Page, faults: ControlFaultController, dialogName: CardDialogName): Promise<string> {
  faults.clearStubbedReplies();
  if (dialogName === 'select-sheet') {
    await page.locator('.terminal-select-sheet [data-action="close-select"]').first().click();
  }
  if (dialogName !== 'select-sheet') await page.keyboard.press('Escape');
  await page.locator(CLOSED_SELECTOR_BY_DIALOG[dialogName]).first().waitFor({ state: 'detached', timeout: 5000 });
  return `${dialogName} closed`;
}

interface FocusReading {
  description: string;
  isInsideDialog: boolean;
}

const DIALOG_ROOT_SELECTOR_BY_DIALOG: Record<CardDialogName, string> = {
  'resume': '.resume-dialog',
  'workspace-repos': '.dialog:has(.dialog-workspace-list)',
  'select-sheet': '.terminal-select-sheet',
};
const TAB_PRESS_COUNT = 10;
const BEHAVIOR_SETTLE_MS = 400;
const HARNESS_REFUSAL_TEXT = 'Refused by the card-dialogs probe';

async function readFocus(page: Page, rootSelector: string): Promise<FocusReading> {
  return page.evaluate((selector) => {
    const active = document.activeElement;
    if (!active || active === document.body) return { description: 'body', isInsideDialog: false };
    const label = active.getAttribute('aria-label') ?? (active.textContent ?? '').trim().slice(0, 24);
    const classes = typeof active.className === 'string' ? active.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return { description: `${active.tagName.toLowerCase()}.${classes} "${label}"`, isInsideDialog: active.closest(selector) !== null };
  }, rootSelector);
}

async function isDialogOpen(page: Page, dialogName: CardDialogName): Promise<boolean> {
  return (await page.locator(DIALOG_ROOT_SELECTOR_BY_DIALOG[dialogName]).count()) > 0;
}

export async function focusTerminal(page: Page): Promise<string> {
  const terminalInput = page.locator('.xterm-helper-textarea').first();
  if ((await terminalInput.count()) === 0) return 'no terminal input';
  await terminalInput.focus();
  return 'terminal focused';
}

async function readHeaderNotice(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const notice = document.getElementById('header-error-notice');
    if (!notice || notice.hidden) return { isShown: false };
    const bounds = notice.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    return {
      isShown: bounds.height > 0,
      text: (notice.querySelector('span')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
      isTopmostAtCenter: hit !== null && notice.contains(hit),
      isInert: notice.closest('[inert]') !== null,
      opacity: getComputedStyle(notice).opacity,
    };
  });
}

async function closeIfOpen(page: Page, dialogName: CardDialogName): Promise<void> {
  if (!(await isDialogOpen(page, dialogName))) return;
  if (dialogName === 'select-sheet') {
    await page.locator('.terminal-select-sheet [data-action="close-select"]').first().click();
    return;
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(BEHAVIOR_SETTLE_MS);
}

async function reopen(page: Page, faults: ControlFaultController, sessionId: string, dialogName: CardDialogName): Promise<void> {
  await closeIfOpen(page, dialogName);
  await focusTerminal(page);
  await openCardDialog(page, faults, sessionId, dialogName, false);
}

async function tabWalk(page: Page, dialogName: CardDialogName, key: 'Tab' | 'Shift+Tab', escapeShotPath: string): Promise<string[]> {
  const escapes: string[] = [];
  for (let press = 0; press < TAB_PRESS_COUNT; press += 1) {
    await page.keyboard.press(key);
    const focus = await readFocus(page, DIALOG_ROOT_SELECTOR_BY_DIALOG[dialogName]);
    if (focus.isInsideDialog) continue;
    if (escapes.length === 0) await page.screenshot({ path: escapeShotPath });
    escapes.push(focus.description);
  }
  return escapes;
}

async function readSelectedResumeOption(page: Page): Promise<string> {
  return page.evaluate(() => {
    const selected = document.querySelector('.resume-dialog [aria-selected="true"]');
    return (selected?.textContent ?? 'none').replace(/\s+/g, ' ').trim().slice(0, 30);
  });
}

export async function probeCardDialogBehavior(page: Page, faults: ControlFaultController, sessionId: string, dialogName: CardDialogName, isPhone: boolean, shotPrefix: string): Promise<Record<string, unknown>> {
  const root = DIALOG_ROOT_SELECTOR_BY_DIALOG[dialogName];
  const behavior: Record<string, unknown> = {};

  await reopen(page, faults, sessionId, dialogName);
  behavior.focusOnOpen = await readFocus(page, root);
  behavior.tabEscapes = await tabWalk(page, dialogName, 'Tab', `${shotPrefix}--${dialogName}-tab-escape.png`);
  behavior.shiftTabEscapes = await tabWalk(page, dialogName, 'Shift+Tab', `${shotPrefix}--${dialogName}-shift-tab-escape.png`);

  await reopen(page, faults, sessionId, dialogName);
  if (dialogName === 'resume') await page.locator('.resume-dialog [role="option"]').first().focus();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(BEHAVIOR_SETTLE_MS);
  behavior.isOpenAfterEscape = await isDialogOpen(page, dialogName);
  behavior.focusAfterClose = await readFocus(page, root);

  await reopen(page, faults, sessionId, dialogName);
  await page.mouse.click(4, 4);
  await page.waitForTimeout(BEHAVIOR_SETTLE_MS);
  behavior.isOpenAfterBackdropClick = await isDialogOpen(page, dialogName);
  behavior.focusAfterBackdropClose = await readFocus(page, root);

  if (dialogName === 'resume') {
    await reopen(page, faults, sessionId, dialogName);
    await page.locator('.resume-dialog [role="option"]').first().focus();
    await page.keyboard.press('ArrowDown');
    const afterDown = await readSelectedResumeOption(page);
    await page.keyboard.press('ArrowDown');
    const afterSecondDown = await readSelectedResumeOption(page);
    await page.keyboard.press('ArrowUp');
    behavior.resumeKeys = { afterDown, afterSecondDown, afterUp: await readSelectedResumeOption(page), focus: await readFocus(page, root) };

    faults.failRequestType('restart', HARNESS_REFUSAL_TEXT);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(BEHAVIOR_SETTLE_MS * 3);
    behavior.enterRestartRefused = { isOpen: await isDialogOpen(page, dialogName), hasConfirm: (await page.locator('dialog[open] .dialog-title').count()) > 0, notice: await readHeaderNotice(page) };
    faults.clearFailedRequestTypes();
    await closeIfOpen(page, dialogName);
    await page.keyboard.press('Escape');

    await reopen(page, faults, sessionId, dialogName);
    await page.evaluate(async ({ id, registryUrl }) => {
      const registry = await import(registryUrl) as { sessionUIs: Map<string, unknown> };
      Reflect.set(window, '__cardDialogsHeldUi', registry.sessionUIs.get(id));
      registry.sessionUIs.delete(id);
    }, { id: sessionId, registryUrl: CARD_REGISTRY_MODULE_URL });
    await page.locator('.resume-dialog [role="option"]').first().focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(BEHAVIOR_SETTLE_MS);
    behavior.enterAfterSessionRemoved = { isOpen: await isDialogOpen(page, dialogName) };
    await page.evaluate(async ({ id, registryUrl }) => {
      const registry = await import(registryUrl) as { sessionUIs: Map<string, unknown> };
      registry.sessionUIs.set(id, Reflect.get(window, '__cardDialogsHeldUi'));
    }, { id: sessionId, registryUrl: CARD_REGISTRY_MODULE_URL });
  }

  if (dialogName === 'workspace-repos') {
    await reopen(page, faults, sessionId, dialogName);
    faults.failRequestType('set-workspace-repos', HARNESS_REFUSAL_TEXT);
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForTimeout(BEHAVIOR_SETTLE_MS * 3);
    behavior.saveRefused = {
      isOpen: await isDialogOpen(page, dialogName),
      inlineError: ((await page.locator(`${root} .ui-error-line`).last().textContent()) ?? '').trim().slice(0, 80),
      notice: await readHeaderNotice(page),
    };
    faults.clearFailedRequestTypes();
  }

  if (isPhone) {
    await reopen(page, faults, sessionId, dialogName);
    const hrefBefore = page.url();
    await page.evaluate(() => { history.back(); });
    await page.waitForTimeout(BEHAVIOR_SETTLE_MS * 2);
    behavior.backGesture = { isOpen: await isDialogOpen(page, dialogName), didUrlChange: page.url() !== hrefBefore };
    if (page.url() !== hrefBefore) await page.evaluate(() => { history.forward(); });
    await page.waitForTimeout(BEHAVIOR_SETTLE_MS);
  }

  await closeIfOpen(page, dialogName);
  return behavior;
}

const CONFIRM_MODULE_URL = '/session-card/modal.ts';

async function probeConfirmPromptTab(page: Page, shotPrefix: string): Promise<Record<string, unknown>> {
  await focusTerminal(page);
  await page.evaluate(async (moduleUrl) => {
    const modal = await import(moduleUrl) as { openConfirmDialog: (options: { title: string; message: string; confirmLabel: string }) => void };
    modal.openConfirmDialog({ title: 'Remove session', message: 'The card-dialogs probe opened this prompt.', confirmLabel: 'Remove' });
  }, CONFIRM_MODULE_URL);
  const root = 'dialog[open]';
  await page.locator(root).first().waitFor({ state: 'visible', timeout: 5000 });
  const escapes: Record<string, string[]> = { tab: [], shiftTab: [] };
  for (const [name, key] of [['tab', 'Tab'], ['shiftTab', 'Shift+Tab']] as const) {
    for (let press = 0; press < TAB_PRESS_COUNT; press += 1) {
      await page.keyboard.press(key);
      const focus = await readFocus(page, root);
      if (focus.isInsideDialog) continue;
      if (escapes[name].length === 0) await page.screenshot({ path: `${shotPrefix}--confirm-${name}-escape.png` });
      escapes[name].push(focus.description);
    }
  }
  await page.keyboard.press('Escape');
  await page.locator(root).first().waitFor({ state: 'detached', timeout: 5000 });
  return { tabEscapes: escapes.tab, shiftTabEscapes: escapes.shiftTab };
}

export async function writeCardDialogBehavior(page: Page, faults: ControlFaultController, sessionId: string, isPhone: boolean, outputPath: string): Promise<string> {
  const behaviorByDialog: Record<string, unknown> = {};
  for (const dialogName of ['resume', 'workspace-repos', 'select-sheet'] as const) {
    behaviorByDialog[dialogName] = await probeCardDialogBehavior(page, faults, sessionId, dialogName, isPhone, outputPath.replace(/\.json$/, ''));
  }
  behaviorByDialog['confirm-prompt'] = await probeConfirmPromptTab(page, outputPath.replace(/\.json$/, ''));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(behaviorByDialog, null, 2)}\n`);
  const failures = cardDialogBehaviorFailures(behaviorByDialog, isPhone);
  if (failures.length > 0) throw new Error(`card dialog behavior differs from main: ${failures.join('; ')} (see ${outputPath})`);
  return `behavior matches main, written to ${outputPath}`;
}

export function readPath(record: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((value, key) => (value && typeof value === 'object' ? Reflect.get(value, key) : undefined), record);
}

const EXPECTED_CARD_DIALOG_BEHAVIOR: readonly [string, unknown][] = [
  ['resume.tabEscapes', []], ['resume.shiftTabEscapes', []],
  ['workspace-repos.tabEscapes', []], ['workspace-repos.shiftTabEscapes', []],
  ['confirm-prompt.tabEscapes', []], ['confirm-prompt.shiftTabEscapes', []],
  ['resume.focusOnOpen.isInsideDialog', true], ['workspace-repos.focusOnOpen.isInsideDialog', true],
  ['resume.isOpenAfterEscape', false], ['workspace-repos.isOpenAfterEscape', false],
  ['resume.isOpenAfterBackdropClick', false], ['workspace-repos.isOpenAfterBackdropClick', false],
  ['resume.focusAfterClose.description', 'textarea.xterm-helper-textarea "Terminal input"'],
  ['resume.focusAfterBackdropClose.description', 'textarea.xterm-helper-textarea "Terminal input"'],
  ['resume.resumeKeys.afterDown', 'Fresh startNew conversation. T'],
  ['resume.resumeKeys.afterSecondDown', 'Fix the login redirect3h agolo'],
  ['resume.resumeKeys.afterUp', 'Fresh startNew conversation. T'],
  ['resume.resumeKeys.focus.isInsideDialog', true],
  ['resume.enterRestartRefused.isOpen', false], ['resume.enterRestartRefused.hasConfirm', false],
  ['resume.enterAfterSessionRemoved.isOpen', false],
  ['workspace-repos.saveRefused.isOpen', true],
  ['workspace-repos.saveRefused.inlineError', 'Could not update the workspace.'],
  ['workspace-repos.saveRefused.notice.isShown', true],
  ['workspace-repos.saveRefused.notice.text', 'Workspace repositories Could not update the workspace.'],
  ['workspace-repos.saveRefused.notice.isTopmostAtCenter', false],
];

const EXPECTED_PHONE_BACK_GESTURES: readonly [string, unknown][] = [
  ['resume.backGesture', { isOpen: true, didUrlChange: false }],
  ['workspace-repos.backGesture', { isOpen: false, didUrlChange: true }],
  ['select-sheet.backGesture', { isOpen: false, didUrlChange: true }],
];

const WORKSPACE_FOCUS_AFTER_CLOSE_ON_MAIN = { desktop: 'textarea.xterm-helper-textarea "Terminal input"', phone: 'body' };

function cardDialogBehaviorFailures(behaviorByDialog: Record<string, unknown>, isPhone: boolean): string[] {
  const viewportRows: [string, unknown][] = [['workspace-repos.focusAfterClose.description', isPhone ? WORKSPACE_FOCUS_AFTER_CLOSE_ON_MAIN.phone : WORKSPACE_FOCUS_AFTER_CLOSE_ON_MAIN.desktop], ...(isPhone ? EXPECTED_PHONE_BACK_GESTURES : [])];
  return [...EXPECTED_CARD_DIALOG_BEHAVIOR, ...viewportRows]
    .filter(([dottedPath, expected]) => JSON.stringify(readPath(behaviorByDialog, dottedPath.split('.'))) !== JSON.stringify(expected))
    .map(([dottedPath, expected]) => `${dottedPath} is ${JSON.stringify(readPath(behaviorByDialog, dottedPath.split('.')))}, main gives ${JSON.stringify(expected)}`);
}
