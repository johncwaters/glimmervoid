import { STATES } from '#shared/states.ts';
import { borrowCard, getBorrowedCardId, releaseCard } from '../card-host.ts';
import { adoptElement, queryTag, releaseElement } from '../dom-helpers.ts';
import { beginRename, beginTitleEdit } from '../session-card/card-titles.ts';
import { mountSessionName } from '../session-card/SessionName.tsx';
import { mountTaskTitle } from '../session-card/TaskTitle.tsx';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import { onSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { setTerminalActiveViewer } from '../session-card/terminal.ts';
import { hostRemoteView, shownRemoteView, takeRemoteViewOffScreen } from '../machines/machine-frame-host.ts';
import { shownRemoteMark } from '../machines/machines-view.ts';
import { onMachinesApplied } from '../state/collections/machines.ts';
import { createSessionPageButtons } from '../page-registry.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { clock } from '#shared/clock.ts';
import { resetClockText } from '../usage-limit-text-core.ts';
import { createTerminalKeyBar } from './terminal-key-bar.ts';
import { mountTerminalScreen } from './TerminalScreen.tsx';
import type { TerminalChromeState } from './TerminalScreen.tsx';

function returnToCard(adopted: HTMLElement | null, borrowingSlot: HTMLElement) {
  if (!adopted) return;
  releaseElement(adopted);
  if (adopted.parentElement === borrowingSlot) adopted.remove();
}

export function createTerminalScreen({ onBack }: { onBack?: () => void }) {
  const chrome = createSyncedSignal<TerminalChromeState>({ shownSession: null, shownRemote: null });
  const keyBar = createTerminalKeyBar(() => shownId);
  const pageButtons = createSessionPageButtons({ style: 'phone' });
  const { screen, topBar, badge, nameHost, titleHost, actionSlot, cardSlot, remoteSlot } = mountTerminalScreen({
    state: chrome,
    pageButtons: pageButtons.element,
    keyStrip: keyBar.element,
    onBack: () => onBack?.(),
  });
  keyBar.listenIn(cardSlot);
  const nameField = mountSessionName(nameHost, '', { className: 'phone-terminal-name', beginEdit: () => (shownId ? beginRename(shownId, { returnsFocusToTerminal: false }) : null) });
  const titleField = mountTaskTitle(titleHost, null, { className: 'session-task-title phone-terminal-title', beginEdit: () => (shownId ? beginTitleEdit(shownId) : null) });

  let shownId: string | null = null;

  let adoptedActions: HTMLDivElement | null = null;
  let adoptedTags: HTMLDivElement | null = null;
  let fieldBorrowerUi: SessionUi | null = null;

  function isTerminalTap(target: EventTarget | null) {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    if (!ui || !(target instanceof Element)) return false;
    return target === ui.termWrap || ui.term?.element?.contains(target) === true;
  }

  cardSlot.addEventListener('click', (event) => {
    if (isTerminalTap(event.target)) keyBar.focusTerminal();
  });

  function paint() {
    const ui = shownId ? sessionUIs.get(shownId) : null;
    const hasSession = !!ui;
    keyBar.element.hidden = !hasSession;
    pageButtons.element.hidden = !hasSession;
    pageButtons.showSession(hasSession ? shownId : null);
    keyBar.syncKeyboardOpen();
    if (!hasSession) {
      chrome.update({ shownSession: null, shownRemote: shownRemoteView() ? { mark: shownRemoteMark() } : null });
      return;
    }
    const state = ui.currentState || STATES.DORMANT;
    chrome.update({
      shownRemote: null,
      shownSession: { state, awaitingBackgroundTasks: ui.awaitingBackgroundTasks === true, pendingPromptKind: ui.pendingPromptKind ?? null, agentId: ui.agent ?? null, elapsedText: sessionElapsedText(ui), limitResetText: ui.usageLimit ? resetClockText(ui.usageLimit.resetsAtMs, clock.nowMs()) : null },
    });
    const sessionName = ui.card?.dataset.session || shownId;
    nameField.show(sessionName ?? '');
    titleField.show(ui.taskTitle, sessionName ?? '');
  }

  function releaseBorrowedChrome() {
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
    takeRemoteViewOffScreen();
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
    takeRemoteViewOffScreen();
    const currentId = shownId;
    if (!currentId) return;
    sessionUIs.get(currentId)?.menu.close();
    setTerminalActiveViewer(sessionUIs.get(currentId), currentId, false);
  }

  function reveal() {
    refresh();
    hostRemoteView(remoteSlot);
    const currentId = shownId;
    if (!currentId) return;
    const ui = sessionUIs.get(currentId);
    if (!ui) return;
    setTerminalActiveViewer(ui, currentId, true);
    markSessionSeen(currentId);
  }

  onMachinesApplied(() => { if (shownRemoteView()) paint(); });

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
