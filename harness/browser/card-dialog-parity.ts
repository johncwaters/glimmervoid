import fs from 'node:fs';
import type { Page } from 'playwright-core';
import { ServerMessage } from '../../shared/contracts/control-messages.ts';
import type { CardDialogName } from './card-dialogs.ts';
import { focusTerminal, openCardDialog, readPath } from './card-dialogs.ts';
import { showPhoneBoardsScreen } from './boards.ts';
import type { ControlFaultController } from './continuity.ts';

export type SecondViewerAct = 'remove' | 'restart';

const SETTLE_MS = 1500;
const SECOND_VIEWER_SETTLE_MS = 5000;
const NOTICE_LIFETIME_WATCH_MS = 12_000;
const TAB_PRESSES = 14;
const HEADER_NOTICE_ID = 'header-error-notice';
const SERVER_REFUSAL_TEXT = 'This session is not a workspace';
const REFUSED_CONVERSATION_ID = 'bad id!';
const ROOT_BY_DIALOG: Record<CardDialogName, string> = {
  'resume': '.resume-dialog',
  'workspace-repos': '.dialog:has(.dialog-workspace-list)',
  'select-sheet': '.terminal-select-sheet',
};

async function readCardState(page: Page, sessionId: string, dialogName: CardDialogName): Promise<Record<string, unknown>> {
  return page.evaluate(async ({ id, root, registryUrl }) => {
    const registry = await import(registryUrl) as { sessionUIs: Map<string, { card: HTMLElement }> };
    const card = registry.sessionUIs.get(id)?.card ?? null;
    const status = card?.querySelector<HTMLElement>('.session-action-status') ?? null;
    const notice = document.getElementById('header-error-notice');
    const dialog = document.querySelector(root);
    const active = document.activeElement;
    const focusName = (): string => {
      if (!(active instanceof HTMLElement) || active === document.body) return 'page body';
      if (active === dialog) return 'dialog itself';
      const label = active.getAttribute('aria-label') ?? active.closest('label')?.textContent ?? active.textContent ?? '';
      return label.replace(/\s+/g, ' ').trim().slice(0, 24);
    };
    return {
      isDialogOpen: dialog !== null,
      dialogError: [...(dialog?.querySelectorAll('.dialog-error') ?? [])].map((element) => element.textContent?.trim() ?? '').join('|'),
      hasCard: card !== null,
      cardLine: status && !status.hidden ? status.textContent?.trim() ?? '' : null,
      noticeText: notice && !notice.hidden ? notice.querySelector('span')?.textContent?.replace(/\s+/g, ' ').trim() ?? '' : null,
      focus: focusName(),
      isFocusInDialog: dialog !== null && dialog.contains(active),
    };
  }, { id: sessionId, root: ROOT_BY_DIALOG[dialogName], registryUrl: '/session-card/card-registry.ts' });
}

function offerRefusedConversation(faults: ControlFaultController, sessionId: string): void {
  const reply = {
    type: 'conversations', id: sessionId, current: null,
    conversations: [{ id: REFUSED_CONVERSATION_ID, title: 'Refused by the server', cwd: '/repos/alpha/app', worktreePath: '/repos/alpha/app', worktreeName: 'app', gitBranch: null, mtime: Date.now() - 3_600_000 }],
  };
  const parsed = ServerMessage.safeParse({ ...reply, requestId: 'card-dialog-parity' });
  if (!parsed.success) throw new Error(`conversations stub does not match the reply schema: ${parsed.error.message}`);
  faults.stubRequestReply('list-conversations', () => ({ reply }));
}

async function probeRefusedRestart(page: Page, faults: ControlFaultController, sessionId: string): Promise<Record<string, unknown>> {
  await openCardDialog(page, faults, sessionId, 'resume', false);
  await page.keyboard.press('Escape');
  await page.locator(ROOT_BY_DIALOG.resume).waitFor({ state: 'detached', timeout: 5000 });
  faults.clearStubbedReplies();
  offerRefusedConversation(faults, sessionId);
  await openCardDialog(page, faults, sessionId, 'resume', true);
  await page.locator('.resume-dialog .resume-item').first().click();
  await page.locator('.resume-dialog .resume-item').first().focus();
  faults.startCountingClientFrames();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  const restartFrames = faults.stopCountingClientFrames().filter((type) => type.includes('restart'));
  faults.clearStubbedReplies();
  return { restartFrames, ...await readCardState(page, sessionId, 'resume') };
}

interface DomNodeIds {
  backendNodeId: number;
  children?: DomNodeIds[];
}

function backendNodeIdsWithin(node: DomNodeIds): number[] {
  return [node.backendNodeId, ...(node.children ?? []).flatMap(backendNodeIdsWithin)];
}

async function accessibleNoticeNodes(page: Page): Promise<string[]> {
  const client = await page.context().newCDPSession(page);
  const { result } = await client.send('Runtime.evaluate', { expression: `document.getElementById('${HEADER_NOTICE_ID}')` });
  const { node } = await client.send('DOM.describeNode', { objectId: result.objectId, depth: -1 });
  const noticeNodeIds = new Set(backendNodeIdsWithin(node));
  const tree = await client.send('Accessibility.getFullAXTree');
  await client.detach();
  return tree.nodes
    .filter((axNode) => !axNode.ignored && axNode.backendDOMNodeId !== undefined && noticeNodeIds.has(axNode.backendDOMNodeId))
    .map((axNode) => `${String(axNode.role?.value)}:${String(axNode.name?.value ?? '')}`)
    .filter((label) => label.includes(SERVER_REFUSAL_TEXT));
}

async function probeNoticeOverDialog(page: Page, faults: ControlFaultController, sessionId: string, shotPrefix: string): Promise<Record<string, unknown>> {
  await openCardDialog(page, faults, sessionId, 'workspace-repos', false);
  faults.startCountingClientFrames();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(SETTLE_MS);
  const saveFrames = faults.stopCountingClientFrames().filter((type) => type === 'set-workspace-repos');
  const afterSave = await readCardState(page, sessionId, 'workspace-repos');
  await page.screenshot({ path: `${shotPrefix}--notice-over-dialog.png` });
  const accessible = await accessibleNoticeNodes(page);
  const reached: string[] = [];
  for (let press = 0; press < TAB_PRESSES; press += 1) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(() => document.getElementById('header-error-notice')?.contains(document.activeElement) ?? false)) reached.push(`press ${press + 1}`);
  }
  const scriptFocus = await page.evaluate(() => {
    const button = document.querySelector<HTMLElement>('#header-error-notice button');
    button?.focus();
    return document.activeElement === button;
  });
  await page.waitForTimeout(NOTICE_LIFETIME_WATCH_MS);
  const afterWait = await readCardState(page, sessionId, 'workspace-repos');
  const point = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll<HTMLElement>('#header-error-notice button')].filter((button) => button.getClientRects().length > 0);
    const bounds = buttons.at(-1)?.getBoundingClientRect();
    return bounds ? { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 } : null;
  });
  if (point) await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(SETTLE_MS);
  const afterDismissClick = await readCardState(page, sessionId, 'workspace-repos');
  await page.screenshot({ path: `${shotPrefix}--notice-after-click.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(SETTLE_MS);
  const accessibleOnceClosed = await accessibleNoticeNodes(page);
  const afterClose = await readCardState(page, sessionId, 'workspace-repos');
  return { accessibleOnceClosed, afterClose, saveFrames, afterSave, accessible, reachedByTab: reached, scriptFocus, afterWait, hadDismissPoint: point !== null, afterDismissClick };
}

type Promised = readonly [promise: string, recordedPath: string, expected: unknown];

const SAVE_REFUSED_NOTICE = `Workspace repositories ${SERVER_REFUSAL_TEXT}`;

function parityPromises(isPhone: boolean): Promised[] {
  return [
    ['a restart from the resume dialog asks the server once', 'refusedRestart.restartFrames', ['force-restart']],
    ['the resume dialog closes on restart', 'refusedRestart.isDialogOpen', false],
    ['a refused restart says why on the card', 'refusedRestart.cardLine', 'Invalid conversation id'],
    ['a refused restart says why in the header notice', 'refusedRestart.noticeText', 'Restart session Invalid conversation id'],
    ['focus returns to the terminal after the resume dialog', 'refusedRestart.focus', 'Terminal input'],
    ['Save asks the server once', 'noticeOverDialog.saveFrames', ['set-workspace-repos']],
    ['a refused Save keeps the dialog open', 'noticeOverDialog.afterSave.isDialogOpen', true],
    ['a refused Save says why in the dialog', 'noticeOverDialog.afterSave.dialogError', SERVER_REFUSAL_TEXT],
    ['a refused Save says why in the header notice', 'noticeOverDialog.afterSave.noticeText', SAVE_REFUSED_NOTICE],
    ['after a refused Save focus is inside the dialog', 'noticeOverDialog.afterSave.isFocusInDialog', true],
    ['after a refused Save focus is on the first checkbox', 'noticeOverDialog.afterSave.focus', 'app'],
    ['a screen reader does not reach the notice behind the open dialog', 'noticeOverDialog.accessible', []],
    ['a screen reader reaches the notice once the dialog is closed', 'noticeOverDialog.accessibleOnceClosed', [`StaticText: ${SERVER_REFUSAL_TEXT}`]],
    ['Tab never reaches the notice behind the open dialog', 'noticeOverDialog.reachedByTab', []],
    ['script focus cannot reach the notice behind the open dialog', 'noticeOverDialog.scriptFocus', false],
    ['Tab presses from the first checkbox end on Save', 'noticeOverDialog.afterWait.focus', 'Save'],
    ['the notice is still shown after twelve seconds', 'noticeOverDialog.afterWait.noticeText', SAVE_REFUSED_NOTICE],
    ['the notice shows its dismiss button', 'noticeOverDialog.hadDismissPoint', true],
    ['a press on the notice does not dismiss it', 'noticeOverDialog.afterDismissClick.noticeText', SAVE_REFUSED_NOTICE],
    ['a press on the notice closes the dialog only where the notice is over the backdrop', 'noticeOverDialog.afterDismissClick.isDialogOpen', isPhone],
    ['a press on the notice leaves focus', 'noticeOverDialog.afterDismissClick.focus', isPhone ? 'dialog itself' : 'Terminal input'],
    ['Escape closes the dialog', 'noticeOverDialog.afterClose.isDialogOpen', false],
    ['focus returns to the terminal after the workspace dialog', 'noticeOverDialog.afterClose.focus', 'Terminal input'],
  ];
}

function secondViewerPromises(dialogName: CardDialogName, act: SecondViewerAct, isPhone: boolean): Promised[] {
  const common: Promised[] = [
    [`the second viewer's ${act} is accepted`, 'actOk', true],
    ['focus starts on the terminal', 'beforeOpen.focus', 'Terminal input'],
    ['the dialog stays open when another viewer acts', 'afterAct.isDialogOpen', true],
    ['the card is gone only after a removal', 'afterAct.hasCard', act === 'restart'],
    ['another viewer acting raises no notice', 'afterAct.noticeText', null],
  ];
  if (dialogName === 'resume') {
    return [...common,
      ['the dialog opens on Continue', 'before.focus', 'ContinueKeeps this conve'],
      ['focus stays on Continue when another viewer acts', 'afterAct.focus', 'ContinueKeeps this conve'],
      ['Enter asks for a restart only while the session exists', 'sentFrames', act === 'restart' ? ['force-restart'] : []],
      ['Enter closes the dialog', 'afterPress.isDialogOpen', false],
      ['Enter raises no notice', 'afterPress.noticeText', null],
      ['Enter leaves focus', 'afterPress.focus', act === 'restart' ? 'Terminal input' : 'page body'],
    ];
  }
  if (dialogName === 'workspace-repos') {
    return [...common,
      ['the dialog opens on Cancel', 'before.focus', 'Cancel'],
      ['focus stays on Cancel when another viewer acts', 'afterAct.focus', 'Cancel'],
      ['Save asks the server once', 'sentFrames', ['set-workspace-repos']],
      ['a refused Save keeps the dialog open', 'afterPress.isDialogOpen', true],
      ['a refused Save says why in the dialog', 'afterPress.dialogError', SERVER_REFUSAL_TEXT],
      ['a refused Save says why in the header notice', 'afterPress.noticeText', SAVE_REFUSED_NOTICE],
      ['after a refused Save focus is inside the dialog', 'afterPress.isFocusInDialog', true],
      ['after a refused Save focus is on the first checkbox', 'afterPress.focus', 'app'],
    ];
  }
  return [...common,
    ['the sheet leaves focus on the terminal', 'before.focus', 'Terminal input'],
    ['focus stays until the terminal is gone', 'afterAct.focus', isPhone && act === 'remove' ? 'page body' : 'Terminal input'],
    ['Close asks the server nothing', 'sentFrames', []],
    ['Close closes the sheet', 'afterPress.isDialogOpen', false],
    ['Close leaves focus on the page', 'afterPress.focus', 'page body'],
  ];
}

function assertPromises(recorded: Record<string, unknown>, promises: readonly Promised[], outputPath: string): string {
  fs.writeFileSync(outputPath, `${JSON.stringify(recorded, null, 2)}\n`);
  const broken = promises
    .map(([promise, recordedPath, expected]) => ({ promise, expected: JSON.stringify(expected), found: JSON.stringify(readPath(recorded, recordedPath.split('.'))) }))
    .filter(({ expected, found }) => expected !== found)
    .map(({ promise, expected, found }) => `${promise}: expected ${expected}, found ${String(found)}`);
  if (broken.length > 0) throw new Error(`${broken.length} of ${promises.length} promises broken: ${broken.join('; ')} (see ${outputPath})`);
  return `${promises.length} promises kept, written to ${outputPath}`;
}

export async function writeCardDialogParity(page: Page, faults: ControlFaultController, sessionId: string, isPhone: boolean, outputPath: string): Promise<string> {
  await focusTerminal(page);
  const refusedRestart = await probeRefusedRestart(page, faults, sessionId);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.xterm-helper-textarea').first().waitFor({ state: 'attached', timeout: 20_000 });
  await page.waitForTimeout(SETTLE_MS);
  await focusTerminal(page);
  const noticeOverDialog = await probeNoticeOverDialog(page, faults, sessionId, outputPath.replace(/\.json$/, ''));
  return assertPromises({ refusedRestart, noticeOverDialog }, parityPromises(isPhone), outputPath);
}

export async function writeSecondViewerParity(page: Page, faults: ControlFaultController, sessionId: string, dialogName: CardDialogName, actKind: SecondViewerAct, act: () => Promise<Record<string, unknown> | null>, isPhone: boolean, outputPath: string): Promise<string> {
  await focusTerminal(page);
  const beforeOpen = await readCardState(page, sessionId, dialogName);
  await openCardDialog(page, faults, sessionId, dialogName, false);
  const before = await readCardState(page, sessionId, dialogName);
  const actReply = await act();
  await page.waitForTimeout(SECOND_VIEWER_SETTLE_MS);
  const afterAct = await readCardState(page, sessionId, dialogName);
  await page.screenshot({ path: outputPath.replace(/\.json$/, '.png') });
  faults.startCountingClientFrames();
  if (dialogName === 'resume' && afterAct.isDialogOpen) await page.locator('.resume-dialog [role="option"]').first().press('Enter');
  if (dialogName === 'workspace-repos' && afterAct.isDialogOpen) await page.getByRole('button', { name: 'Save' }).click();
  if (dialogName === 'select-sheet' && afterAct.isDialogOpen) await page.locator('[data-action="close-select"]').click();
  await page.waitForTimeout(SETTLE_MS);
  const sentFrames = faults.stopCountingClientFrames().filter((type) => /restart|start-session|workspace|resume/.test(type));
  const afterPress = await readCardState(page, sessionId, dialogName);
  return assertPromises({ actOk: actReply?.ok ?? null, actError: actReply?.error ?? null, beforeOpen, before, afterAct, sentFrames, afterPress }, secondViewerPromises(dialogName, actKind, isPhone), outputPath);
}

const OVERLAY_MODULE_URL = '/session-card/modal.ts';
const WAKES_MODULE_URL = '/session-card/session-wakes.ts';
const INGEST_MODULE_URL = '/state/ingest.ts';

async function focusedIdAfter(page: Page, act: () => Promise<void>): Promise<string> {
  await act();
  await page.waitForTimeout(100);
  return page.evaluate(() => document.activeElement?.id || (document.activeElement?.tagName.toLowerCase() ?? 'none'));
}

const HELD_REPLY_MS = 5000;

interface SecondEnter {
  frames: number;
  isPressedControlStillDisabled: boolean;
}

async function paintTwice(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); }); }));
}

async function framesAfterTwoEnters(page: Page, faults: ControlFaultController, frameType: string): Promise<SecondEnter> {
  faults.setReplyDelayMs(HELD_REPLY_MS);
  faults.setPushDelayMs(HELD_REPLY_MS);
  faults.startCountingClientFrames();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const isPressedControlStillDisabled = await page.locator('.dialog button:disabled').count() === 1;
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  return { frames: faults.stopCountingClientFrames().filter((type) => type === frameType).length, isPressedControlStillDisabled };
}

interface WakePush {
  shownWakeIds: readonly string[];
  focusedWakeId: string;
  pushedWakeIds: readonly string[];
  isPressedFirst: boolean;
}

const WAKE_PUSHES: Readonly<Record<'kept' | 'gone' | 'unpressedGone' | 'unpressedMoved', WakePush>> = {
  kept: { shownWakeIds: ['w11', 'w12'], focusedWakeId: 'w12', pushedWakeIds: ['w12', 'w11'], isPressedFirst: true },
  gone: { shownWakeIds: ['w21', 'w22'], focusedWakeId: 'w22', pushedWakeIds: ['w21'], isPressedFirst: true },
  unpressedGone: { shownWakeIds: ['w31', 'w32'], focusedWakeId: 'w31', pushedWakeIds: ['w32'], isPressedFirst: false },
  unpressedMoved: { shownWakeIds: ['w41', 'w42', 'w43'], focusedWakeId: 'w42', pushedWakeIds: ['w43', 'w42', 'w41'], isPressedFirst: false },
};

const WAKE_LIST_LABEL = 'Wakes set for this session';

const WAKE_PUSH_PROMISES: readonly Promised[] = [
  ['a push that keeps the waiting wake: the second Enter cancels no other wake', 'wakePushes.kept.cancelled', 'w12'],
  ['a push that keeps the waiting wake leaves focus waiting on the dialog', 'wakePushes.kept.focus', 'dialog'],
  ['a push that drops the waiting wake: the second Enter cancels no other wake', 'wakePushes.gone.cancelled', 'w22'],
  ['a push that drops the waiting wake puts focus on the list', 'wakePushes.gone.focus', WAKE_LIST_LABEL],
  ['a push that drops the focused wake: Enter cancels no other wake', 'wakePushes.unpressedGone.cancelled', ''],
  ['a push that drops the focused wake puts focus on the list', 'wakePushes.unpressedGone.focus', WAKE_LIST_LABEL],
  ['after a push that drops the waiting wake Shift+Tab stays in the dialog', 'wakePushes.gone.shiftTab', 'Close'],
  ['after a push that drops the focused wake Shift+Tab stays in the dialog', 'wakePushes.unpressedGone.shiftTab', 'Close'],
  ['a push that moves the focused wake keeps its focus', 'wakePushes.unpressedMoved.focus', 'Cancel wake w42'],
];

async function pushWakes(page: Page, sessionId: string, wakeIds: readonly string[], shouldOpen: boolean): Promise<void> {
  await page.evaluate(async ({ id, ids, isOpening, moduleUrl, ingestUrl }) => {
    const { ingestControlMessage } = await import(ingestUrl) as { ingestControlMessage: (message: Record<string, unknown>) => string };
    ingestControlMessage({ type: 'session-wakes', id, wakes: ids.map((wakeId) => ({ id: wakeId, kind: 'in', pattern: null, text: wakeId, nextFireAt: Date.now() + 3_600_000, nextFire: '' })) });
    if (!isOpening) return;
    const { openSessionWakes } = await import(moduleUrl) as { openSessionWakes: (sessionId: string) => void };
    openSessionWakes(id);
  }, { id: sessionId, ids: [...wakeIds], isOpening: shouldOpen, moduleUrl: WAKES_MODULE_URL, ingestUrl: INGEST_MODULE_URL });
  await paintTwice(page);
}

async function enterAfterWakePush(page: Page, faults: ControlFaultController, sessionId: string, { shownWakeIds, focusedWakeId, pushedWakeIds, isPressedFirst }: WakePush): Promise<{ cancelled: string; focus: string; shiftTab: string }> {
  const cancelledWakeIds: string[] = [];
  faults.setReplyDelayMs(HELD_REPLY_MS);
  faults.stubRequestReply('cancel-wake', (frame, nextSeq) => {
    cancelledWakeIds.push(String(frame.wake));
    return { reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq } };
  });
  await pushWakes(page, sessionId, shownWakeIds, true);
  await page.getByRole('button', { name: `Cancel wake ${focusedWakeId}` }).focus();
  if (isPressedFirst) await page.keyboard.press('Enter');
  await paintTwice(page);
  await pushWakes(page, sessionId, pushedWakeIds, false);
  const focus = await page.evaluate(() => {
    const active = document.activeElement;
    return active?.getAttribute('aria-label') ?? (active?.classList.contains('dialog') ? 'dialog' : active?.tagName.toLowerCase() ?? 'none');
  });
  const wakeRows = page.locator('.session-wake-rows');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(SETTLE_MS);
  await page.keyboard.press('Shift+Tab');
  const shiftTab = await page.evaluate(() => (document.activeElement === document.body ? 'page' : document.activeElement?.textContent ?? 'none'));
  if (await wakeRows.count() > 0) await page.keyboard.press('Escape');
  await wakeRows.waitFor({ state: 'detached', timeout: 5000 });
  faults.clearStubbedReplies();
  faults.setReplyDelayMs(0);
  return { cancelled: cancelledWakeIds.join(' '), focus, shiftTab };
}

async function enterAfterEveryWakePush(page: Page, faults: ControlFaultController, sessionId: string): Promise<Record<string, unknown>> {
  const outcomes: Record<string, unknown> = {};
  for (const [name, wakePush] of Object.entries(WAKE_PUSHES)) {
    outcomes[name] = await enterAfterWakePush(page, faults, sessionId, wakePush);
  }
  return outcomes;
}

async function countWakeCancels(page: Page, faults: ControlFaultController, sessionId: string): Promise<SecondEnter> {
  await page.evaluate(async ({ id, moduleUrl, ingestUrl }) => {
    const wakes = await import(moduleUrl) as { openSessionWakes: (id: string) => void };
    const { ingestControlMessage } = await import(ingestUrl) as { ingestControlMessage: (message: Record<string, unknown>) => string };
    const wake = (wakeId: string) => ({ id: wakeId, kind: 'in', pattern: null, text: wakeId, nextFireAt: Date.now() + 3_600_000, nextFire: '' });
    ingestControlMessage({ type: 'session-wakes', id, wakes: [wake('w1'), wake('w2')] });
    wakes.openSessionWakes(id);
  }, { id: sessionId, moduleUrl: WAKES_MODULE_URL, ingestUrl: INGEST_MODULE_URL });
  await paintTwice(page);
  await page.getByRole('button', { name: 'Cancel wake w1' }).focus();
  const cancelFrames = await framesAfterTwoEnters(page, faults, 'cancel-wake');
  await page.keyboard.press('Escape');
  await page.locator('.session-wake-rows').waitFor({ state: 'detached', timeout: 5000 });
  faults.setReplyDelayMs(0);
  faults.setPushDelayMs(0);
  return cancelFrames;
}

async function countBoardCreates(page: Page, faults: ControlFaultController): Promise<{ fromField: SecondEnter; fromButton: SecondEnter }> {
  await showPhoneBoardsScreen(page);
  await page.locator('.boards-view .wb-empty').getByRole('button', { name: 'new board', exact: true }).click();
  await page.getByRole('textbox', { name: 'Board title', exact: true }).fill('One board');
  await paintTwice(page);
  faults.failRequestType('whiteboard-create', 'Refused by the harness');
  const fromField = await framesAfterTwoEnters(page, faults, 'whiteboard-create');
  faults.clearFailedRequestTypes();
  await page.locator('.dialog button:enabled', { hasText: 'Create board' }).waitFor({ timeout: HELD_REPLY_MS });
  await page.getByRole('button', { name: 'Create board', exact: true }).focus();
  return { fromField, fromButton: await framesAfterTwoEnters(page, faults, 'whiteboard-create') };
}

const BOARD_CREATE_PROMISES: readonly Promised[] = [
  ['two Enter presses in the name field send one create', 'boardCreates.fromField.frames', 1],
  ['Create board was still waiting at the second Enter in the name field', 'boardCreates.fromField.isPressedControlStillDisabled', true],
  ['after a refusal, two Enter presses on Create board create one board', 'boardCreates.fromButton.frames', 1],
  ['Create board was still waiting at the second Enter', 'boardCreates.fromButton.isPressedControlStillDisabled', true],
];

export async function writeSecondEnter(page: Page, faults: ControlFaultController, sessionId: string, isPhone: boolean, outputPath: string): Promise<string> {
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  const wakePushes = await enterAfterEveryWakePush(page, faults, sessionId);
  const wakeCancels = await countWakeCancels(page, faults, sessionId);
  const boardCreates = isPhone ? await countBoardCreates(page, faults) : null;
  faults.reset();
  return assertPromises({ wakeCancels, wakePushes, boardCreates }, [
    ['two Enter presses on a wake cancel one wake', 'wakeCancels.frames', 1],
    ['the pressed wake was still waiting at the second Enter', 'wakeCancels.isPressedControlStillDisabled', true],
    ...WAKE_PUSH_PROMISES,
    ...(isPhone ? BOARD_CREATE_PROMISES : []),
  ], outputPath);
}

export async function writeOverlayFocus(page: Page, outputPath: string): Promise<string> {
  await page.evaluate(async (moduleUrl) => {
    const modal = await import(moduleUrl) as { createModalOverlay: () => { dialog: HTMLElement } };
    const { dialog } = modal.createModalOverlay();
    const radio = (id: string, isChecked: boolean): string => `<input type="radio" name="overlay-focus" id="${id}" ${isChecked ? 'checked' : ''}>`;
    dialog.innerHTML = `${radio('first-radio', false)}${radio('checked-radio', true)}${radio('last-radio', false)}<button id="to-remove">Remove</button><button id="to-disable">Disable</button><button id="last-button">Last</button>`;
  }, OVERLAY_MODULE_URL);
  const focusElement = (id: string): Promise<void> => page.locator(`#${id}`).focus();
  await focusElement('checked-radio');
  const shiftTabFromCheckedRadio = await focusedIdAfter(page, () => page.keyboard.press('Shift+Tab'));
  const tabFromLastButton = await focusedIdAfter(page, () => page.keyboard.press('Tab'));
  await focusElement('to-remove');
  const afterFocusedRemoved = await focusedIdAfter(page, () => page.evaluate(() => { document.getElementById('to-remove')?.remove(); }));
  await focusElement('to-disable');
  await focusedIdAfter(page, () => page.evaluate(() => { document.getElementById('to-disable')?.setAttribute('disabled', ''); }));
  const isFocusInsideWhileDisabled = await page.evaluate(() => document.querySelector('.dialog')?.contains(document.activeElement) ?? false);
  const isControlFocusedWhileDisabled = await page.evaluate(() => document.activeElement?.matches('button, input') ?? false);
  const afterFocusedEnabledAgain = await focusedIdAfter(page, () => page.evaluate(() => { document.getElementById('to-disable')?.removeAttribute('disabled'); }));
  return assertPromises({ shiftTabFromCheckedRadio, tabFromLastButton, afterFocusedRemoved, isFocusInsideWhileDisabled, isControlFocusedWhileDisabled, afterFocusedEnabledAgain }, [
    ['Shift+Tab from the checked radio wraps to the last control', 'shiftTabFromCheckedRadio', 'last-button'],
    ['Tab from the last control wraps to the checked radio', 'tabFromLastButton', 'checked-radio'],
    ['removing the focused control moves focus to the first control', 'afterFocusedRemoved', 'checked-radio'],
    ['disabling the focused control keeps focus inside the dialog', 'isFocusInsideWhileDisabled', true],
    ['while the pressed control is disabled no control has focus, so a second Enter presses nothing', 'isControlFocusedWhileDisabled', false],
    ['enabling the pressed control again moves focus to the first control', 'afterFocusedEnabledAgain', 'checked-radio'],
  ], outputPath);
}
