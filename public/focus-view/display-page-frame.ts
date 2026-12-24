import { BOARD_PAGE_PANE_QUERY, BoardPageContentHeight, boardPagePath } from '#shared/contracts/whiteboard.ts';
import {
  DISPLAY_PICKER_MODE_MESSAGE,
  DisplayPickerArmedMessage,
  DisplayPickerCancelMessage,
  DisplayPickerPickedMessage,
} from '#shared/contracts/session-displays.ts';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { themePageOnLoad } from '../page-frame-theme.ts';
import { serverOfSession } from '../control-ws.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { createSandboxedFrame } from '../SandboxedFrame.tsx';
import sessionDisplayPickDeliverAction from '../state/actions/session-display-pick-deliver.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { INITIAL_PICKER_STATE, reducePickerState } from './display-pane-core.ts';
import type { PickedDisplayElement, PickerEvent, PickerState } from './display-pane-core.ts';

type DisplayPage = Extract<DisplayElement, { type: 'page' }>;

const FITTED_HEIGHT_MIN_PX = 40;
const FITTED_HEIGHT_MAX_PX = 4000;
const PICKER_ARMED_TIMEOUT_MS = 1500;
const UNPICKABLE_PAGE_ERROR = 'This page cannot be picked.';

function displayPageUrlOf(source: DisplayPage['source']): string {
  return source.kind === 'port' ? source.basePath : `${boardPagePath(source)}?${BOARD_PAGE_PANE_QUERY}`;
}

export interface FittedHeight {
  css: string;
}

export interface DisplayPagePickerBridge {
  server: () => ServerKey;
  state: () => PickerState;
  toggle: () => void;
  cancel: () => void;
  reset: () => void;
  setNote: (note: string) => void;
  deliver: (submit: boolean) => void;
  notifyPicked: (picked: PickedDisplayElement) => void;
  notifyArmed: () => void;
  subscribeMode: (listener: (isPicking: boolean) => void) => () => void;
}

const activePickerCancellers = new Set<() => boolean>();

export function cancelActiveDisplayPicker(): boolean {
  let didCancel = false;
  for (const cancelIfPicking of activePickerCancellers) {
    if (cancelIfPicking()) didCancel = true;
  }
  return didCancel;
}

function createArmedTimer(onTimeout: () => void): { start: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const start = (): void => {
    timer = setTimeout(() => {
      timer = null;
      onTimeout();
    }, PICKER_ARMED_TIMEOUT_MS);
  };
  return { start, stop };
}

function serverOfShownSession(sessionId: string | null): ServerKey {
  return sessionId === null ? HOME_SERVER : serverOfSession(sessionId);
}

export function createDisplayPickerBridge(readSessionId: () => string | null): DisplayPagePickerBridge {
  const pickerState = createSyncedSignal<PickerState>(INITIAL_PICKER_STATE);
  const modeListeners = new Set<(isPicking: boolean) => void>();
  let deliveryGeneration = 0;
  const armedTimer = createArmedTimer(() => applyEvent({ type: 'failed', error: UNPICKABLE_PAGE_ERROR }));

  const cancelIfPicking = (): boolean => {
    if (pickerState.peek().phase !== 'picking') return false;
    applyEvent({ type: 'cancel' });
    return true;
  };

  function applyEvent(event: PickerEvent): void {
    const previous = pickerState.peek();
    const next = reducePickerState(previous, event);
    if (next === previous) return;
    if (event.type === 'reset' || event.type === 'cancel') deliveryGeneration += 1;
    pickerState.update(next);
    const isPicking = next.phase === 'picking';
    if ((previous.phase === 'picking') === isPicking) return;
    armedTimer.stop();
    if (isPicking) armedTimer.start();
    if (isPicking) activePickerCancellers.add(cancelIfPicking);
    if (!isPicking) activePickerCancellers.delete(cancelIfPicking);
    for (const listener of modeListeners) listener(isPicking);
  }

  function deliver(submit: boolean): void {
    const current = pickerState.peek();
    const sessionId = readSessionId();
    if (current.phase !== 'picked' || current.picked === null || sessionId === null) return;
    const { selector, tag, textSnippet } = current.picked;
    const note = current.note.trim();
    const generation = ++deliveryGeneration;
    applyEvent({ type: 'submit' });
    sessionDisplayPickDeliverAction({ sessionId, selector, tag, textSnippet, note: note || undefined, submit }).then(
      (outcome) => {
        if (generation !== deliveryGeneration) return;
        applyEvent(outcome.ok ? { type: 'delivered' } : { type: 'failed', error: outcome.cause || 'Could not deliver the picked element.' });
      },
      () => {
        if (generation === deliveryGeneration) applyEvent({ type: 'failed', error: 'Could not deliver the picked element.' });
      },
    );
  }

  return {
    server: () => serverOfShownSession(readSessionId()),
    state: pickerState.read,
    toggle: () => applyEvent({ type: 'toggle' }),
    cancel: () => applyEvent({ type: 'cancel' }),
    reset: () => applyEvent({ type: 'reset' }),
    setNote: (note) => applyEvent({ type: 'set-note', note }),
    deliver,
    notifyPicked: (picked) => applyEvent({ type: 'pick', picked }),
    notifyArmed: () => {
      armedTimer.stop();
      applyEvent({ type: 'armed' });
    },
    subscribeMode: (listener) => {
      modeListeners.add(listener);
      return () => { modeListeners.delete(listener); };
    },
  };
}

function postPickerMode(frame: HTMLIFrameElement, active: boolean): void {
  frame.contentWindow?.postMessage({ type: DISPLAY_PICKER_MODE_MESSAGE, active }, '*');
}

export function mountDisplayPage(
  host: HTMLElement,
  page: DisplayPage,
  server: ServerKey,
  lastFittedHeight: FittedHeight,
  picker?: DisplayPagePickerBridge | null,
): () => void {
  const frame = createSandboxedFrame({ source: { kind: 'url', url: displayPageUrlOf(page.source), server }, className: 'display-page-frame', title: page.alt, allowsScripts: true });
  frame.style.height = page.height === undefined ? lastFittedHeight.css : `${page.height}px`;
  const onMessage = (event: MessageEvent<unknown>): void => {
    if (event.source !== frame.contentWindow) return;
    if (page.height === undefined) {
      const report = BoardPageContentHeight.safeParse(event.data);
      if (report.success) {
        lastFittedHeight.css = `${Math.min(Math.max(report.data.contentHeight, FITTED_HEIGHT_MIN_PX), FITTED_HEIGHT_MAX_PX)}px`;
        frame.style.height = lastFittedHeight.css;
        return;
      }
    }
    if (!picker) return;
    const picked = DisplayPickerPickedMessage.safeParse(event.data);
    if (picked.success) {
      picker.notifyPicked({ selector: picked.data.selector, tag: picked.data.tag, textSnippet: picked.data.textSnippet });
      return;
    }
    if (DisplayPickerArmedMessage.safeParse(event.data).success) {
      picker.notifyArmed();
      return;
    }
    if (DisplayPickerCancelMessage.safeParse(event.data).success && picker.state().phase === 'picking') picker.cancel();
  };
  const needsMessages = page.height === undefined || Boolean(picker);
  if (needsMessages) window.addEventListener('message', onMessage);
  const stopModeSync = picker ? picker.subscribeMode((isPicking) => postPickerMode(frame, isPicking)) : () => {};
  themePageOnLoad(frame, host, () => {
    if (picker) postPickerMode(frame, picker.state().phase === 'picking');
  });
  host.append(frame);
  return () => {
    stopModeSync();
    if (needsMessages) window.removeEventListener('message', onMessage);
    frame.remove();
  };
}
