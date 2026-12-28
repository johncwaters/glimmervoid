import { clock, shiftDayKey } from '#shared/clock.ts';
import type { WakeView } from '#shared/contracts/wakes.ts';
import cancelWakeAction from '../state/actions/cancel-wake.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { hasAnyWakes, onSessionWakesApplied, wakesOf } from '../state/collections/session-wakes.ts';
import { sessionPendingRequestKey } from '../state/sessions-core.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { runSessionAction } from './card-actions.ts';
import { showWakesDialog } from './WakesDialog.tsx';
import { wakeFocusTarget, wakeRowOf } from './session-wakes-core.ts';
import type { WakeRow } from './session-wakes-core.ts';
import { describeWakeTime } from './wake-time-core.ts';

const wakeTimesVersion = createSyncedSignal(0);
let dayTurnTimer: ReturnType<typeof setTimeout> | null = null;
const DAY_TURN_SETTLE_MS = 1000;

const WAKE_TIME_FORMAT = {
  dayKeyOf: (moment: number) => clock.dayKeyOf(moment),
  shiftDayKey,
  hourMinuteOf: (moment: number) => clock.format(moment, 'hour-minute'),
  monthDayOf: (moment: number) => clock.format(moment, 'month-day'),
};

function wakeTimeText(wake: WakeView): string {
  if (wake.kind === 'source') return 'watching';
  return describeWakeTime(wake.nextFireAt, clock.nowMs(), WAKE_TIME_FORMAT);
}

export function hasPendingWakes(sessionId: string): boolean {
  return wakesOf(sessionId).length > 0;
}

export function nextWakeTextOf(sessionId: string): string | null {
  wakeTimesVersion.read();
  const sessionWakes = wakesOf(sessionId);
  const nextTimedWake = sessionWakes.find((wake) => wake.kind !== 'source');
  if (nextTimedWake) return wakeTimeText(nextTimedWake);
  const firstSourceWake = sessionWakes.at(0);
  if (!firstSourceWake) return null;
  return firstSourceWake.pattern ? `watching ${firstSourceWake.pattern}` : 'watching';
}

function cancelWakeKeyOf(sessionId: string, wakeId: string): string {
  return sessionPendingRequestKey('cancel-wake', sessionId, wakeId);
}

function wakeRowsOf(sessionId: string): WakeRow[] {
  wakeTimesVersion.read();
  return wakesOf(sessionId).map((wake) => wakeRowOf(wake, wakeTimeText(wake)));
}

function rowOfWake(list: HTMLElement, wakeId: string): HTMLElement | null {
  return list.querySelector<HTMLElement>(`[data-wake-id="${CSS.escape(wakeId)}"]`);
}

function focusList(list: HTMLElement): void {
  list.tabIndex = 0;
  list.focus({ preventScroll: true });
}

interface PressedWake {
  id: string;
  wasCancelPending: boolean;
}

const NO_PRESSED_WAKE: PressedWake = { id: '', wasCancelPending: false };

function keepFocusOffOtherWakes(list: HTMLElement, focusedBefore: Element | null, pressedWake: PressedWake): PressedWake {
  const pressedButton = rowOfWake(list, pressedWake.id)?.querySelector('button') ?? null;
  const isPressedCancelPending = pressedButton?.disabled === true;
  const target = wakeFocusTarget({
    isFocusOnRow: focusedBefore !== list && focusedBefore !== null && (list.contains(focusedBefore) || isDetachedRowControl(focusedBefore)),
    isFocusHeldForPressedWake: pressedWake.wasCancelPending && focusedBefore?.contains(list) === true,
    isFocusedRowShown: focusedBefore?.isConnected === true,
    isPressedRowShown: pressedButton !== null,
    isPressedCancelPending,
  });
  if (target === 'list') focusList(list);
  if (target === 'pressed-button') pressedButton?.focus();
  if (target === 'focused-control' && focusedBefore instanceof HTMLElement && document.activeElement !== focusedBefore) focusedBefore.focus({ preventScroll: true });
  return pressedWake.wasCancelPending && !isPressedCancelPending ? NO_PRESSED_WAKE : { id: pressedWake.id, wasCancelPending: isPressedCancelPending };
}

function isDetachedRowControl(element: Element | null): boolean {
  return element?.isConnected === false && element.closest('.session-wake-row') !== null;
}

export function openSessionWakes(sessionId: string): void {
  let pressedWake = NO_PRESSED_WAKE;
  showWakesDialog({
    readRows: () => wakeRowsOf(sessionId),
    isCancelPending: (wakeId) => sessionsCollection.state.pendingRequests.includes(cancelWakeKeyOf(sessionId, wakeId)),
    cancelWake: (wakeId) => {
      pressedWake = { id: wakeId, wasCancelPending: false };
      void runSessionAction(sessionId, cancelWakeAction({ id: sessionId, wake: wakeId }));
    },
    keepFocus: (list, focusedBefore) => { pressedWake = keepFocusOffOtherWakes(list, focusedBefore, pressedWake); },
  });
}

function repaintAtNextDayTurn(): void {
  if (dayTurnTimer !== null) clearTimeout(dayTurnTimer);
  dayTurnTimer = null;
  if (!hasAnyWakes()) return;
  const nowMs = clock.nowMs();
  dayTurnTimer = setTimeout(() => {
    wakeTimesVersion.update((count) => count + 1);
    repaintAtNextDayTurn();
  }, clock.startOfDay(nowMs, -1) - nowMs + DAY_TURN_SETTLE_MS);
}

onSessionWakesApplied(() => repaintAtNextDayTurn());
