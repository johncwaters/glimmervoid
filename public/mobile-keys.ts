import type { OperatorActionOf } from '#shared/contracts/control-messages.ts';
import { PAPERCLIP_ICON_PATH } from './svg-dom.ts';

const CLIPBOARD_ACTION = 'clipboard';

const UPLOAD_ACTION = 'upload';

export type TerminalTextAction = 'select' | 'copy-screen' | 'copy-output';

const TERMINAL_TEXT_ACTIONS: ReadonlySet<string> = new Set<TerminalTextAction>(['select', 'copy-screen', 'copy-output']);

const ARROW_SLIDE_START_PX = 24;
const ARROW_SLIDE_RELEASE_PX = 12;
const ARROW_SLIDE_TURN_RATIO = 1.5;
const SLOWEST_SLIDE_REPEAT_INTERVAL_MS = 250;

const ARROW_SLIDE_SPEEDS = [
  { fromPx: 120, repeatIntervalMs: 40 },
  { fromPx: 64, repeatIntervalMs: 110 },
] as const;

export type ArrowKeyId = 'left' | 'up' | 'down' | 'right';

export interface MobileKey {
  id: OperatorActionOf<'phone-keys'>;
  label: string;
  bytes: string | null;
  action?: string;
  iconPath?: string;
  isArrow?: boolean;
  title: string;
}

export const MOBILE_KEYS: readonly Readonly<MobileKey>[] = Object.freeze([
  Object.freeze({ id: 'esc', label: 'Esc', bytes: '\x1b', title: 'Send Escape' }),
  Object.freeze({ id: 'tab', label: 'Tab', bytes: '\x09', title: 'Send Tab' }),
  Object.freeze({ id: 'shift-tab', label: `${String.fromCharCode(0x21e7)}Tab`, bytes: '\x1b[Z', title: 'Send Shift+Tab' }),
  Object.freeze({ id: 'left', label: String.fromCharCode(0x2190), bytes: '\x1b[D', isArrow: true, title: 'Arrow left' }),
  Object.freeze({ id: 'up', label: String.fromCharCode(0x2191), bytes: '\x1b[A', isArrow: true, title: 'Arrow up' }),
  Object.freeze({ id: 'down', label: String.fromCharCode(0x2193), bytes: '\x1b[B', isArrow: true, title: 'Arrow down' }),
  Object.freeze({ id: 'right', label: String.fromCharCode(0x2192), bytes: '\x1b[C', isArrow: true, title: 'Arrow right' }),
  Object.freeze({ id: 'enter', label: 'Enter', bytes: '\r', title: 'Send Enter' }),
  Object.freeze({ id: 'slash', label: '/', bytes: '/', title: 'Type a slash' }),
  Object.freeze({ id: 'pipe', label: '|', bytes: '|', title: 'Type a pipe' }),
  Object.freeze({ id: 'tilde', label: '~', bytes: '~', title: 'Type a tilde' }),
  Object.freeze({ id: 'dash', label: '-', bytes: '-', title: 'Type a dash' }),
  Object.freeze({ id: 'q', label: 'q', bytes: 'q', title: 'Type q' }),
  Object.freeze({ id: 'paste', label: 'Paste', bytes: null, action: CLIPBOARD_ACTION, title: 'Paste from the clipboard' }),
  Object.freeze({ id: 'attach', label: 'Attach', bytes: null, action: UPLOAD_ACTION, iconPath: PAPERCLIP_ICON_PATH, title: 'Upload a photo or file to this session' }),
  Object.freeze({ id: 'select', label: 'Select', bytes: null, action: 'select', title: 'Select text from the terminal' }),
  Object.freeze({ id: 'copy-screen', label: 'Copy screen', bytes: null, action: 'copy-screen', title: 'Copy the text on screen' }),
  Object.freeze({ id: 'copy-output', label: 'Copy output', bytes: null, action: 'copy-output', title: 'Copy the last command output' }),
]);

export const ARROW_KEY_IDS: readonly string[] = Object.freeze(['left', 'up', 'down', 'right']);

export const ARROWS_SLOT = 'arrows';
export const MORE_SLOT = 'more';
export const CONTROL_SLOT = 'ctrl';
export const ALT_SLOT = 'alt';

export const STRIP_SLOTS: readonly string[] = Object.freeze(['esc', MORE_SLOT, ARROWS_SLOT, 'enter', 'attach']);

export const MORE_SHEET_SLOTS: readonly string[] = Object.freeze([ALT_SLOT, CONTROL_SLOT, 'tab', 'shift-tab', 'slash', 'pipe', 'tilde', 'dash', 'q', 'paste', 'select', 'copy-screen', 'copy-output']);

export type StickyModifierState = 'off' | 'once' | 'locked';
export type StickyModifierEvent = 'tap' | 'double-tap' | 'key-sent';

const STICKY_MODIFIER_TRANSITIONS: Readonly<Record<StickyModifierState, Readonly<Partial<Record<StickyModifierEvent, StickyModifierState>>>>> = Object.freeze({
  off: Object.freeze({ tap: 'once', 'double-tap': 'locked' }),
  once: Object.freeze({ tap: 'off', 'double-tap': 'locked', 'key-sent': 'off' }),
  locked: Object.freeze({ tap: 'off' }),
});

export function nextStickyModifierState(current: StickyModifierState, event: StickyModifierEvent): StickyModifierState {
  return STICKY_MODIFIER_TRANSITIONS[current][event] ?? current;
}

export function mobileKeyBytes(id: string) {
  const key = MOBILE_KEYS.find((k) => k.id === id);
  if (!key) return null;
  return key.bytes;
}

export function isClipboardKey(key: Pick<MobileKey, 'action'> | null | undefined) {
  return !!key && key.action === CLIPBOARD_ACTION;
}

function isTerminalTextAction(action: string | undefined): action is TerminalTextAction {
  return action !== undefined && TERMINAL_TEXT_ACTIONS.has(action);
}

export function terminalTextActionOf(key: Pick<MobileKey, 'action'> | null | undefined): TerminalTextAction | null {
  const action = key?.action;
  return isTerminalTextAction(action) ? action : null;
}

export function isUploadKey(key: Pick<MobileKey, 'action'> | null | undefined) {
  return !!key && key.action === UPLOAD_ACTION;
}

function isHorizontalSlide(deltaXPx: number, deltaYPx: number, slidArrowKeyId: ArrowKeyId | null): boolean {
  const horizontalPx = Math.abs(deltaXPx);
  const verticalPx = Math.abs(deltaYPx);
  if (slidArrowKeyId === null) return horizontalPx >= verticalPx;
  if (slidArrowKeyId === 'left' || slidArrowKeyId === 'right') return horizontalPx * ARROW_SLIDE_TURN_RATIO >= verticalPx;
  return horizontalPx > verticalPx * ARROW_SLIDE_TURN_RATIO;
}

export function arrowSlide(deltaXPx: number, deltaYPx: number, slidArrowKeyId: ArrowKeyId | null): { arrowKeyId: ArrowKeyId; repeatIntervalMs: number } | null {
  const isHorizontal = isHorizontalSlide(deltaXPx, deltaYPx, slidArrowKeyId);
  const distancePx = isHorizontal ? deltaXPx : deltaYPx;
  const leastDistancePx = slidArrowKeyId === null ? ARROW_SLIDE_START_PX : ARROW_SLIDE_RELEASE_PX;
  if (Math.abs(distancePx) < leastDistancePx) return null;
  const repeatIntervalMs = ARROW_SLIDE_SPEEDS.find(({ fromPx }) => Math.abs(distancePx) >= fromPx)?.repeatIntervalMs ?? SLOWEST_SLIDE_REPEAT_INTERVAL_MS;
  const [backwardKeyId, forwardKeyId] = isHorizontal ? ['left', 'right'] as const : ['up', 'down'] as const;
  return { arrowKeyId: distancePx > 0 ? forwardKeyId : backwardKeyId, repeatIntervalMs };
}
