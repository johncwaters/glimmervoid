import { clock, shiftDayKey } from '#shared/clock.ts';
import type { WakeView } from '#shared/contracts/wakes.ts';
import { el } from '../dom-helpers.ts';
import { createSignal } from '../signal.ts';
import { SIGNAL_TIER } from '../signal-core.ts';
import cancelWakeAction from '../state/actions/cancel-wake.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { hasAnyWakes, onSessionWakesApplied, wakesOf } from '../state/collections/session-wakes.ts';
import { watchCollection } from '../state/define-collection.ts';
import { sessionPendingRequestKey } from '../state/sessions-core.ts';
import { button } from '../ui/button.ts';
import { runSessionAction } from './card-actions.ts';
import { buildDialogShell } from './modal.ts';
import { describeWakeTime } from './wake-time-core.ts';

let openWakeList: { sessionId: string; list: HTMLElement } | null = null;
let lastPressedCancelWakeKey = '';
let dayTurnTimer: ReturnType<typeof setTimeout> | null = null;
const DAY_TURN_SETTLE_MS = 1000;

const WAKE_TIME_FORMAT = {
  dayKeyOf: (moment: number) => clock.dayKeyOf(moment),
  shiftDayKey,
  hourMinuteOf: (moment: number) => clock.format(moment, 'hour-minute'),
  monthDayOf: (moment: number) => clock.format(moment, 'month-day'),
};

function wakeTimeText(wake: WakeView): string {
  return describeWakeTime(wake.nextFireAt, clock.nowMs(), WAKE_TIME_FORMAT);
}

export function hasPendingWakes(sessionId: string): boolean {
  return wakesOf(sessionId).length > 0;
}

export function paintWakeChip(slot: HTMLElement, sessionId: string): void {
  slot.dataset.wakeChipFor = sessionId;
  const nextWake = wakesOf(sessionId).at(0);
  slot.hidden = nextWake === undefined;
  if (!nextWake) {
    slot.replaceChildren();
    return;
  }
  const chip = createSignal(
    { key: 'wake', text: `wake ${wakeTimeText(nextWake)}`, look: null, tier: SIGNAL_TIER.settled },
    { className: 'session-wake-chip', ariaLabel: 'Show the wakes set for this session', onActivate: () => openSessionWakes(sessionId) },
  );
  slot.replaceChildren(chip);
}

function paintCancelWakeButton(btnCancelWake: HTMLButtonElement): void {
  const cancelWakeKey = btnCancelWake.dataset.cancelWakeKey ?? '';
  const wasDisabled = btnCancelWake.disabled;
  btnCancelWake.disabled = sessionsCollection.state.pendingRequests.includes(cancelWakeKey);
  const isPressedButtonEnabledAgain = wasDisabled && !btnCancelWake.disabled && cancelWakeKey === lastPressedCancelWakeKey;
  if (isPressedButtonEnabledAgain && document.activeElement?.contains(btnCancelWake)) btnCancelWake.focus();
}

function paintCancelWakeButtons(): void {
  if (openWakeList) cancelWakeButtonsIn(openWakeList.list).forEach(paintCancelWakeButton);
}

function buildWakeDetails(wake: WakeView): HTMLElement {
  const details = el('span', 'session-wake-row-details');
  details.append(
    el('span', 'session-wake-row-time', wakeTimeText(wake)),
    el('span', 'session-wake-row-schedule', wake.kind === 'cron' ? `cron ${wake.pattern ?? ''}` : wake.id),
    el('span', 'session-wake-row-text', wake.text),
  );
  return details;
}

function cancelWakeKeyOf(sessionId: string, wake: WakeView): string {
  return sessionPendingRequestKey('cancel-wake', sessionId, wake.id);
}

function buildWakeRow(sessionId: string, wake: WakeView): HTMLElement {
  const row = el('li', 'session-wake-row');
  const btnCancelWake = button({ variant: 'quiet', size: 'small', label: 'Cancel wake' });
  btnCancelWake.setAttribute('aria-label', `Cancel wake ${wake.id}`);
  btnCancelWake.dataset.cancelWakeKey = cancelWakeKeyOf(sessionId, wake);
  paintCancelWakeButton(btnCancelWake);
  btnCancelWake.addEventListener('click', () => {
    lastPressedCancelWakeKey = cancelWakeKeyOf(sessionId, wake);
    void runSessionAction(sessionId, cancelWakeAction({ id: sessionId, wake: wake.id }));
  });
  row.append(buildWakeDetails(wake), btnCancelWake);
  return row;
}

function cancelWakeButtonsIn(list: HTMLElement): HTMLButtonElement[] {
  return [...list.querySelectorAll<HTMLButtonElement>('button[data-cancel-wake-key]')];
}

function keepFocusOffOtherWakes(list: HTMLElement, changeRows: () => void): void {
  const focused = document.activeElement;
  const isFocusInList = list.contains(focused);
  const pressedButton = cancelWakeButtonsIn(list).find((btnCancelWake) => btnCancelWake.dataset.cancelWakeKey === lastPressedCancelWakeKey);
  changeRows();
  if (isFocusInList && focused instanceof HTMLElement && focused.isConnected) {
    focused.focus({ preventScroll: true });
    return;
  }
  const isFocusHeldForGoneButton = pressedButton?.isConnected === false && focused?.contains(list) === true;
  if (!isFocusInList && !isFocusHeldForGoneButton) return;
  list.tabIndex = 0;
  list.focus({ preventScroll: true });
}

function paintWakeList(list: HTMLElement, sessionId: string): void {
  const rowsByCancelWakeKey = new Map(cancelWakeButtonsIn(list).map((btnCancelWake) => [btnCancelWake.dataset.cancelWakeKey, btnCancelWake.parentElement]));
  const rows = wakesOf(sessionId).map((wake) => {
    const shownRow = rowsByCancelWakeKey.get(cancelWakeKeyOf(sessionId, wake));
    if (!shownRow) return buildWakeRow(sessionId, wake);
    shownRow.firstElementChild?.replaceWith(buildWakeDetails(wake));
    return shownRow;
  });
  keepFocusOffOtherWakes(list, () => {
    if (rows.length > 0) list.replaceChildren(...rows);
    if (rows.length === 0) list.replaceChildren(el('li', 'session-wake-row-empty', 'No wakes are set for this session.'));
  });
}

export function openSessionWakes(sessionId: string): void {
  const { dialog, close, actions, btnCancel } = buildDialogShell({ title: 'Wakes', cancelLabel: 'Close' });
  const hint = el('p', 'dialog-message', 'The session set these with glimmervoid wake. Each one is typed into the session when it comes due.');
  const list = el('ul', 'session-wake-rows');
  list.setAttribute('aria-label', 'Wakes set for this session');
  paintWakeList(list, sessionId);
  dialog.append(hint, list, actions);
  openWakeList = { sessionId, list };
  btnCancel.addEventListener('click', () => {
    openWakeList = null;
    close();
  });
}

function chipSlots(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-wake-chip-for]')];
}

function repaint(isRepainted: (sessionId: string) => boolean): void {
  for (const slot of chipSlots()) {
    const sessionId = slot.dataset.wakeChipFor ?? '';
    if (isRepainted(sessionId)) paintWakeChip(slot, sessionId);
  }
  if (openWakeList?.list.isConnected && isRepainted(openWakeList.sessionId)) paintWakeList(openWakeList.list, openWakeList.sessionId);
}

function repaintAtNextDayTurn(): void {
  if (dayTurnTimer !== null) clearTimeout(dayTurnTimer);
  dayTurnTimer = null;
  if (!hasAnyWakes()) return;
  const nowMs = clock.nowMs();
  dayTurnTimer = setTimeout(() => {
    repaint(() => true);
    repaintAtNextDayTurn();
  }, clock.startOfDay(nowMs, -1) - nowMs + DAY_TURN_SETTLE_MS);
}

onSessionWakesApplied((message) => {
  if (message.type === 'snapshot') repaint(() => true);
  if (message.type === 'session-wakes' || message.type === 'session-removed') repaint((sessionId) => sessionId === message.id);
  repaintAtNextDayTurn();
});

watchCollection(
  sessionsCollection,
  (state) => state.pendingRequests.join('\0'),
  paintCancelWakeButtons,
);
