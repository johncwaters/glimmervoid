import type { OperatorActionOf } from '#shared/contracts/control-messages.ts';
import type { MobileKey, TerminalTextAction } from '../mobile-keys.ts';
import type { StickyModifierEvent } from '../mobile-keys.ts';
import { ALT_SLOT, CONTROL_SLOT, isClipboardKey, terminalTextActionOf, mobileKeyBytes, nextStickyModifierState } from '../mobile-keys.ts';
import { reportDashboardTelemetry } from '../control-ws.ts';
import { notePageStep } from '../page-life.ts';
import { uploadFileToSession } from '../session-upload.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountKeyStrip } from './KeyStrip.tsx';
import type { KeyStripState, ModifierSlot } from './KeyStrip.tsx';

const CONTROL_BYTES_BY_SYMBOL: Readonly<Record<string, string>> = {
  ' ': '\x00',
  '@': '\x00',
  '[': '\x1b',
  '\\': '\x1c',
  ']': '\x1d',
  '^': '\x1e',
  '_': '\x1f',
  '?': '\x7f',
};

function controlBytesForCharacter(character: string): string | null {
  if (character.length !== 1) return null;
  const lowerCase = character.toLowerCase();
  if (lowerCase >= 'a' && lowerCase <= 'z') return String.fromCharCode(lowerCase.charCodeAt(0) - 96);
  return CONTROL_BYTES_BY_SYMBOL[character] ?? null;
}

interface MobileKeyStripOptions {
  send: (data: string | null | undefined) => void;
  getSessionId?: () => string | null | undefined;
  reportProblem: (text: string) => void;
  toggleKeyboard: () => void;
  pasteText: (text: string, targetSessionId?: string | null) => void;
  runTextAction: (action: TerminalTextAction) => void;
}

const DOUBLE_TAP_WINDOW_MS = 350;

function applyModifiers(bytes: string, { isControlHeld, isAltHeld }: { isControlHeld: boolean; isAltHeld: boolean }) {
  const controlled = isControlHeld ? controlBytesForCharacter(bytes) ?? bytes : bytes;
  return isAltHeld ? `\x1b${controlled}` : controlled;
}

function countPress(keyId: OperatorActionOf<'phone-keys'>): void {
  notePageStep(`key ${keyId}`);
  reportDashboardTelemetry('operator_action', { surface: 'phone-keys', action: keyId });
}

export function createMobileKeyStrip({ send, getSessionId, reportProblem, toggleKeyboard, pasteText, runTextAction }: MobileKeyStripOptions) {
  const strip = createSyncedSignal<KeyStripState>({
    isMoreOpen: false,
    isKeyboardOpen: false,
    modifiers: { [CONTROL_SLOT]: 'off', [ALT_SLOT]: 'off' },
    isUploading: false,
  });
  const lastTapAtMsBySlot: Record<ModifierSlot, number> = { [CONTROL_SLOT]: 0, [ALT_SLOT]: 0 };

  function isHeld(slot: ModifierSlot) {
    return strip.peek().modifiers[slot] !== 'off';
  }

  function applyModifierEvent(slot: ModifierSlot, event: StickyModifierEvent) {
    strip.update((state) => ({ ...state, modifiers: { ...state.modifiers, [slot]: nextStickyModifierState(state.modifiers[slot], event) } }));
  }

  function tapModifier(slot: ModifierSlot, tappedAtMs: number) {
    const isDoubleTap = tappedAtMs - lastTapAtMsBySlot[slot] < DOUBLE_TAP_WINDOW_MS && strip.peek().modifiers[slot] === 'once';
    lastTapAtMsBySlot[slot] = tappedAtMs;
    applyModifierEvent(slot, isDoubleTap ? 'double-tap' : 'tap');
  }

  function modifiersHeld() {
    return { isControlHeld: isHeld(CONTROL_SLOT), isAltHeld: isHeld(ALT_SLOT) };
  }

  function consumeModifiers() {
    applyModifierEvent(CONTROL_SLOT, 'key-sent');
    applyModifierEvent(ALT_SLOT, 'key-sent');
  }

  function sendWithModifiers(bytes: string | null) {
    if (bytes === null) return;
    send(applyModifiers(bytes, modifiersHeld()));
    consumeModifiers();
  }

  function takeModifiedCharacter(character: string) {
    if (!isHeld(CONTROL_SLOT) && !isHeld(ALT_SLOT)) return null;
    if (isHeld(CONTROL_SLOT) && !controlBytesForCharacter(character)) return null;
    const modifiedBytes = applyModifiers(character, modifiersHeld());
    consumeModifiers();
    return modifiedBytes;
  }

  function pressKey(key: Readonly<MobileKey>) {
    if (isClipboardKey(key)) {
      pasteFromClipboard(pasteText, reportProblem, getSessionId?.() ?? null);
      return;
    }
    const textAction = terminalTextActionOf(key);
    if (textAction) {
      runTextAction(textAction);
      return;
    }
    sendWithModifiers(mobileKeyBytes(key.id));
  }

  async function uploadFile(file: File) {
    const sessionId = getSessionId?.();
    if (!sessionId) {
      reportProblem('No session is open to upload to.');
      return;
    }
    strip.update((state) => ({ ...state, isUploading: true }));
    await uploadFileToSession(sessionId, file);
    strip.update((state) => ({ ...state, isUploading: false }));
  }

  function setKeyboardOpen(isOpen: boolean) {
    strip.update((state) => ({ ...state, isKeyboardOpen: isOpen }));
  }

  const container = mountKeyStrip({
    state: strip,
    actions: {
      sendWithModifiers,
      pressKey,
      tapModifier,
      setMoreOpen: (isOpen) => { strip.update((state) => ({ ...state, isMoreOpen: isOpen })); },
      toggleKeyboard,
      uploadFile: (file) => { void uploadFile(file); },
      countPress,
    },
  });

  return { element: container, takeModifiedCharacter, setKeyboardOpen };
}

const PASTE_PERMISSION_TEXT = 'Paste needs clipboard permission.';

function pasteFromClipboard(
  pasteText: (text: string, targetSessionId?: string | null) => void,
  reportProblem: (text: string) => void,
  targetSessionId: string | null,
) {
  let read: Promise<string> | null | undefined = null;
  try {
    read = navigator.clipboard?.readText?.();
  } catch {
    reportProblem(PASTE_PERMISSION_TEXT);
    return;
  }
  if (!read) {
    reportProblem('Paste is unavailable in this browser.');
    return;
  }
  read
    .then((text) => { if (text) pasteText(text, targetSessionId); })
    .catch(() => reportProblem(PASTE_PERMISSION_TEXT));
}
