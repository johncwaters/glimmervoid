import { STATES } from '#shared/states.ts';
import { borrowCard, getBorrowedCardId, releaseCard } from '../card-host.ts';
import { adoptElement, queryTag, releaseElement } from '../dom-helpers.ts';
import { beginRename, beginTitleEdit } from '../session-card/card-titles.ts';
import { mountSessionName } from '../session-card/SessionName.tsx';
import { mountTaskTitle } from '../session-card/TaskTitle.tsx';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { openSelectSheet } from '../session-card/SelectSheet.tsx';
import { copyLastOutput, copyScreen } from '../session-card/touch-select.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import { onSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { setTerminalActiveViewer } from '../session-card/terminal.ts';
import { sendTerminalInput } from '../session-card/terminal-input.ts';
import { createSessionPageButtons } from '../page-registry.ts';
import { splitBoardIdOf } from '../focus-view/focus-view.ts';
import { boardsConnectedTo, onBoardListChanged } from '../whiteboard/board-store.ts';
import { openBoardForSession } from '../whiteboard/board-chips.ts';
import { onSettingsPayloadChanged } from '../state/collections/settings.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { NOT_CONNECTED_TEXT } from '../updates-view-core.ts';
import { resetClockText } from '../usage-limit-text.ts';
import { decideStripContext } from '../mobile-keys.ts';
import type { TerminalTextAction } from '../mobile-keys.ts';
import { createMobileKeyStrip } from './mobile-key-strip.ts';
import { mountTerminalScreen } from './TerminalScreen.tsx';
import type { TerminalChromeState } from './TerminalScreen.tsx';

export function createTerminalScreen({ onBack }: { onBack?: () => void }) {
  const chrome = createSyncedSignal<TerminalChromeState>({ shownSession: null, keyStatusText: '', shownBoardId: null });
  const setKeyStatusText = (text: string) => { chrome.update((current) => ({ ...current, keyStatusText: text })); };
  const { element: keyStrip, takeModifiedCharacter, setKeyboardOpen, setContext: setStripContext } = createMobileKeyStrip({
    send: sendToShownTerminal,
    getSessionId: () => shownId,
    reportProblem: setKeyStatusText,
    toggleKeyboard: toggleTerminalKeyboard,
    pasteText: pasteIntoTerminal,
    runTextAction: runTerminalTextAction,
  });
  const pageButtons = createSessionPageButtons({ style: 'phone' });
  onBoardListChanged(paintBoardButton);
  onSettingsPayloadChanged(paintBoardButton);
  const { screen, topBar, badge, nameHost, titleHost, actionSlot, cardSlot } = mountTerminalScreen({
    state: chrome,
    pageButtons: pageButtons.element,
    keyStrip,
    onBack: () => onBack?.(),
    onOpenBoard: (boardId) => { if (shownId) openBoardForSession(boardId, shownId); },
    onCardSlotFocusChange: syncKeyboardOpen,
  });
  const nameField = mountSessionName(nameHost, '', { className: 'phone-terminal-name', beginEdit: () => (shownId ? beginRename(shownId, { returnsFocusToTerminal: false }) : null) });
  const titleField = mountTaskTitle(titleHost, null, { className: 'session-task-title phone-terminal-title', beginEdit: () => (shownId ? beginTitleEdit(shownId) : null) });

  let shownId: string | null = null;

  let adoptedActions: HTMLDivElement | null = null;
  let adoptedTags: HTMLDivElement | null = null;
  let fieldBorrowerUi: SessionUi | null = null;
  let bufferChangeSubscription: { dispose: () => void } | null = null;
  let bufferWatchedTerminal: SessionUi['term'] | null = null;

  function sendToShownTerminal(data: string | null | undefined) {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui) return;
    ui._resetSoftKeyboardBuffer?.();
    if (sendTerminalInput(ui, data)) { setKeyStatusText(''); return; }
    setKeyStatusText(NOT_CONNECTED_TEXT);
  }

  function runTerminalTextAction(action: TerminalTextAction) {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui?.term) {
      setKeyStatusText(NOT_CONNECTED_TEXT);
      return;
    }
    if (action === 'select') {
      blurShownTerminal();
      openSelectSheet(ui);
      return;
    }
    if (action === 'copy-screen') {
      copyScreen(ui);
      return;
    }
    copyLastOutput(ui);
  }

  function pasteIntoTerminal(text: string) {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui?.term) {
      setKeyStatusText(NOT_CONNECTED_TEXT);
      return;
    }
    ui._resetSoftKeyboardBuffer?.();
    ui.term.paste(text);
  }

  function isShownTerminalFocused() {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    const textarea = ui?.term?.textarea;
    return !!textarea && document.activeElement === textarea;
  }

  function focusShownTerminal() {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    ui?.term?.focus();
  }

  function blurShownTerminal() {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    ui?.term?.blur();
  }

  function focusedCardTextField() {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || !cardSlot.contains(focused) || isShownTerminalFocused()) return null;
    return focused.isContentEditable || focused.matches('input, textarea') ? focused : null;
  }

  function toggleTerminalKeyboard() {
    if (isShownTerminalFocused()) {
      blurShownTerminal();
      return;
    }
    const cardTextField = focusedCardTextField();
    if (cardTextField) {
      cardTextField.blur();
      return;
    }
    focusShownTerminal();
  }

  function syncKeyboardOpen() {
    setKeyboardOpen(isShownTerminalFocused());
  }

  function isTerminalTap(target: EventTarget | null) {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui || !(target instanceof Element)) return false;
    return target === ui.termWrap || ui.term?.element?.contains(target) === true;
  }

  function isTypedIntoTerminal(event: Event) {
    const textarea = (shownId ? sessionUIs.get(shownId) : null)?.term?.textarea;
    return !!textarea && event.target === textarea;
  }

  cardSlot.addEventListener('click', (event) => {
    if (isTerminalTap(event.target)) focusShownTerminal();
  });

  function sendHeldControlChord(typedCharacter: string) {
    if (typedCharacter.length !== 1) return false;
    const modifiedBytes = takeModifiedCharacter(typedCharacter);
    if (!modifiedBytes) return false;
    sendToShownTerminal(modifiedBytes);
    return true;
  }

  cardSlot.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || !isTypedIntoTerminal(event)) return;
    if (!sendHeldControlChord(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  cardSlot.addEventListener('input', (event) => {
    if (!(event instanceof InputEvent) || !event.data || !isTypedIntoTerminal(event)) return;
    if (!sendHeldControlChord(event.data.slice(-1))) return;
    event.stopPropagation();
    const ui = shownId ? sessionUIs.get(shownId) : null;
    ui?._resetSoftKeyboardBuffer?.();
  }, true);

  function boardIdOfShownSession(): string | null {
    if (!shownId) return null;
    return splitBoardIdOf(shownId) ?? boardsConnectedTo(shownId)[0]?.id ?? null;
  }

  function paintBoardButton() {
    const shownBoardId = boardIdOfShownSession();
    chrome.update((current) => (current.shownBoardId === shownBoardId ? current : { ...current, shownBoardId }));
  }

  function paint() {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    const hasSession = !!ui;
    keyStrip.hidden = !hasSession;
    pageButtons.element.hidden = !hasSession;
    pageButtons.showSession(hasSession ? shownId : null);
    paintBoardButton();
    syncKeyboardOpen();
    if (!hasSession) {
      chrome.update((current) => ({ ...current, shownSession: null }));
      return;
    }
    const state = ui.currentState || STATES.DORMANT;
    watchBufferOf(ui.term);
    setStripContext(decideStripContext({ pendingPromptKind: ui.pendingPromptKind, state, bufferType: ui.term?.buffer.active.type, agentDrawsAlternateScreen: ui.agentDrawsAlternateScreen === true }));
    chrome.update((current) => ({
      ...current,
      shownSession: { state, awaitingBackgroundTasks: ui.awaitingBackgroundTasks === true, pendingPromptKind: ui.pendingPromptKind ?? null, agentId: ui.agent ?? null, elapsedText: sessionElapsedText(ui), limitResetText: ui.usageLimit ? resetClockText(ui.usageLimit.resetsAtMs) : null },
    }));
    const sessionName = ui.card?.dataset.session || shownId;
    nameField.show(sessionName ?? '');
    titleField.show(ui.taskTitle, sessionName ?? '');
  }

  function stopWatchingBuffer() {
    bufferChangeSubscription?.dispose();
    bufferChangeSubscription = null;
    bufferWatchedTerminal = null;
  }

  function watchBufferOf(terminal: SessionUi['term'] | null | undefined) {
    if (!terminal || terminal === bufferWatchedTerminal) return;
    stopWatchingBuffer();
    bufferWatchedTerminal = terminal;
    bufferChangeSubscription = terminal.buffer.onBufferChange(() => paint());
  }

  function releaseBorrowedChrome() {
    stopWatchingBuffer();
    fieldBorrowerUi?.menu.close();
    nameField.commit();
    titleField.save();
    if (fieldBorrowerUi) delete fieldBorrowerUi.lentFields;
    fieldBorrowerUi = null;
    returnToCard(adoptedTags, badge);
    adoptedTags = null;
    returnToCard(adoptedActions, actionSlot);
    adoptedActions = null;
  }

  function returnToCard(adopted: HTMLElement | null, borrowingSlot: HTMLElement) {
    if (!adopted) return;
    releaseElement(adopted);
    if (adopted.parentElement === borrowingSlot) adopted.remove();
  }

  function show(sessionId: string) {
    const ui = sessionUIs.get(sessionId);
    if (!ui) return;
    const alreadyShown = shownId === sessionId
      && getBorrowedCardId() === sessionId
      && ui.card.parentElement === cardSlot;
    if (alreadyShown) {
      paint();
      return;
    }
    releaseBorrowedChrome();
    shownId = sessionId;
    borrowCard(ui, sessionId, cardSlot, { className: 'phone-centered' });
    adoptedActions = queryTag(ui.card, '.session-actions', 'div');
    adoptElement(adoptedActions, actionSlot);
    adoptedTags = ui.tags;
    adoptElement(adoptedTags, badge);

    ui.lentFields = { name: nameField, title: titleField };
    fieldBorrowerUi = ui;
    paint();
  }

  function clear() {
    releaseBorrowedChrome();
    if (getBorrowedCardId() === shownId) releaseCard();
    shownId = null;
    paint();
  }

  function refresh() {
    if (!shownId) {
      paint();
      return;
    }
    const ui = sessionUIs.get(shownId);
    if (!ui) {
      clear();
      return;
    }
    if (ui.card.parentElement !== cardSlot) {
      show(shownId);
      if (!screen.hidden) setTerminalActiveViewer(ui, shownId, true);
      return;
    }
    paint();
  }

  function unview() {
    const currentId = shownId;
    if (!currentId) return;
    sessionUIs.get(currentId)?.menu.close();
    setTerminalActiveViewer(sessionUIs.get(currentId), currentId, false);
  }

  function reveal() {
    refresh();
    const currentId = shownId;
    if (!currentId) return;
    const ui = sessionUIs.get(currentId);
    if (!ui) return;
    setTerminalActiveViewer(ui, currentId, true);
    markSessionSeen(currentId);
  }

  onSessionTick(() => {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui) return;
    const elapsedText = sessionElapsedText(ui);
    chrome.update((current) => (current.shownSession ? { ...current, shownSession: { ...current.shownSession, elapsedText } } : current));
  });

  paint();

  return {
    el: screen,
    topBarEl: topBar,
    show,
    clear,
    refresh,
    reveal,
    unview,
    getSessionId: () => shownId,
  };
}
