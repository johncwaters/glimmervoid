import { clearHeaderError, reportHeaderError } from '../action-status.ts';
import { onSoftKeyboardChange, usesSoftKeyboard } from '../form-factor.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { openSelectSheet } from '../session-card/SelectSheet.tsx';
import { copyLastOutput, copyScreen } from '../session-card/touch-select.ts';
import { pasteTerminalText, sendTerminalInput } from '../session-card/terminal-input.ts';
import { showTerminalNotice } from '../session-card/terminal-notices.ts';
import { NOT_CONNECTED_TEXT } from '../updates-view-core.ts';
import type { TerminalTextAction } from '../mobile-keys.ts';
import { isSoftKeyboardOpen, onSoftKeyboardOpenChange } from '../visible-viewport.ts';
import { createMobileKeyStrip } from './mobile-key-strip.ts';

const KEYS_ERROR_SOURCE = 'Terminal keys';

function isSoftKeyboardTracked(): boolean {
  return usesSoftKeyboard() && window.visualViewport != null;
}

function isKeyboardPressed(isFocused: boolean): boolean {
  return isSoftKeyboardTracked() ? isSoftKeyboardOpen() : isFocused;
}

function focusedEditableElement(): HTMLElement | null {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement)) return null;
  return focused.isContentEditable || focused.matches('input, textarea') ? focused : null;
}

interface TerminalKeyBar {
  element: HTMLElement;
  listenIn: (terminalHost: HTMLElement) => void;
  focusTerminal: () => void;
  syncKeyboardOpen: () => void;
}

export function createTerminalKeyBar(shownSessionId: () => string | null): TerminalKeyBar {
  const { element, takeModifiedCharacter, setKeyboardOpen } = createMobileKeyStrip({
    send: sendToTerminal,
    getSessionId: shownSessionId,
    reportProblem,
    toggleKeyboard,
    pasteText,
    runTextAction,
  });

  function shownUi(): SessionUi | null {
    const sessionId = shownSessionId();
    return sessionId ? sessionUIs.get(sessionId) ?? null : null;
  }

  function reportProblem(text: string): void {
    const sessionId = shownSessionId();
    const ui = shownUi();
    if (!sessionId || !ui) return;
    if (!ui.term) {
      reportHeaderError({ source: KEYS_ERROR_SOURCE, sessionId, message: text });
      return;
    }
    showTerminalNotice(ui, 'keys', 'error', text);
  }

  function sendToTerminal(data: string | null | undefined): void {
    const ui = shownUi();
    if (!ui) return;
    ui._resetSoftKeyboardBuffer?.();
    if (sendTerminalInput(ui, data)) {
      clearHeaderError(KEYS_ERROR_SOURCE);
      return;
    }
    if (!ui.term) reportProblem(NOT_CONNECTED_TEXT);
  }

  function runTextAction(action: TerminalTextAction): void {
    const ui = shownUi();
    if (!ui?.term) {
      reportProblem(NOT_CONNECTED_TEXT);
      return;
    }
    if (action === 'select') {
      ui.term.blur();
      openSelectSheet(ui);
      return;
    }
    if (action === 'copy-screen') {
      copyScreen(ui);
      return;
    }
    copyLastOutput(ui);
  }

  function pasteText(text: string, targetSessionId?: string | null): void {
    const ui = (targetSessionId ? sessionUIs.get(targetSessionId) : shownUi()) ?? null;
    if (!ui?.term) {
      reportProblem(NOT_CONNECTED_TEXT);
      return;
    }
    ui._resetSoftKeyboardBuffer?.();
    pasteTerminalText(ui, text);
  }

  function isTerminalFocused(): boolean {
    const textarea = shownUi()?.term?.textarea;
    return !!textarea && document.activeElement === textarea;
  }

  function focusTerminal(): void {
    shownUi()?.term?.focus();
  }

  function toggleKeyboard(): void {
    const editable = focusedEditableElement();
    if (editable && !isTerminalFocused()) {
      editable.blur();
      return;
    }
    if (isTerminalFocused() && (!isSoftKeyboardTracked() || isSoftKeyboardOpen())) {
      shownUi()?.term?.blur();
      return;
    }
    focusTerminal();
  }

  function syncKeyboardOpen(): void { setKeyboardOpen(isKeyboardPressed(isTerminalFocused())); }
  onSoftKeyboardOpenChange(syncKeyboardOpen);
  onSoftKeyboardChange(syncKeyboardOpen);

  function isTypedIntoTerminal(event: Event): boolean {
    const textarea = shownUi()?.term?.textarea;
    return !!textarea && event.target === textarea;
  }

  function sendHeldModifierChord(typedCharacter: string): boolean {
    if (typedCharacter.length !== 1 || !element.checkVisibility()) return false;
    const modifiedBytes = takeModifiedCharacter(typedCharacter);
    if (!modifiedBytes) return false;
    sendToTerminal(modifiedBytes);
    return true;
  }

  function listenIn(terminalHost: HTMLElement): void {
    for (const focusChange of ['focusin', 'focusout']) {
      terminalHost.addEventListener(focusChange, () => { queueMicrotask(syncKeyboardOpen); });
    }

    terminalHost.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || !isTypedIntoTerminal(event)) return;
      if (!sendHeldModifierChord(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);

    terminalHost.addEventListener('input', (event) => {
      if (!(event instanceof InputEvent) || !event.data || !isTypedIntoTerminal(event)) return;
      if (!sendHeldModifierChord(event.data.slice(-1))) return;
      event.stopPropagation();
      shownUi()?._resetSoftKeyboardBuffer?.();
    }, true);
  }

  return { element, listenIn, focusTerminal, syncKeyboardOpen };
}
