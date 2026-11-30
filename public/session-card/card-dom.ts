import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { STATES } from '#shared/states.ts';
import setSessionQuestionManagerAction from '../state/actions/set-session-question-manager.ts';
import snoozeSessionAction from '../state/actions/snooze-session.ts';
import { showSessionActionFailure } from './card-actions.ts';
import { el } from '../dom-helpers.ts';
import { buildMenuItem } from '../ui/popup-menu.ts';
import { CLOSE_ICON_PATH, SWITCH_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { openSwitchAccountDialog } from './card-account.ts';
import { canSwitchSessionModel, openSwitchModelDialog } from './card-model.ts';
import type { CardOptions } from './card-options-core.ts';
import { showLinkPullRequestDialog } from './LinkPullRequestDialog.tsx';
import { openConfirmDialog } from './modal.ts';
import { mountSessionName } from './SessionName.tsx';
import { mountTaskTitle } from './TaskTitle.tsx';
import { mountWakeChip } from './WakeChip.tsx';
import { setSelectedId } from '../review/selection.ts';
import { findSessionUi } from './card-registry.ts';
import { beginRename, beginTitleEdit } from './card-titles.ts';
import { hasPendingWakes, nextWakeTextOf, openSessionWakes } from './session-wakes.ts';
import { button, menuButton } from '../ui/button.ts';
import { canOpenSessionPage, isSessionPageOpen, toggleSessionPage } from '../page-registry.ts';

const CHAT_PAGE_ID = 'chat';

type LinkedPrsPainter = (slot: HTMLElement, sessionId: string) => void;
let paintLinkedPrs: LinkedPrsPainter | null = null;

export function setLinkedPrsPainter(painter: LinkedPrsPainter) {
  paintLinkedPrs = painter;
}

export type { CardOptions };

export function setSessionSaneYolo(sessionId: unknown, saneYolo: boolean) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  if (saneYolo) ui.card.dataset.saneYolo = '';
  if (!saneYolo) delete ui.card.dataset.saneYolo;
}

export function sessionQuestionManagerOf(card: HTMLElement | null): boolean | null {
  const questionManagerState = card?.dataset.questionManager;
  if (questionManagerState === undefined) return null;
  return questionManagerState === 'on';
}

function snoozeSession(sessionId: string) {
  const sendSnooze = () => { void showSessionActionFailure(sessionId, snoozeSessionAction({ id: sessionId })); };
  if (findSessionUi(sessionId)?.currentState !== STATES.RUNNING) { sendSnooze(); return; }
  openConfirmDialog({
    title: 'Snooze',
    message: 'This agent is mid-turn. Snoozing stops it and keeps this conversation for later. Snooze anyway?',
    confirmLabel: 'Snooze',
    onConfirm: sendSnooze,
  });
}

function paintQuestionManager(card: HTMLElement, menuItem: Element | null, isQuestionManagerOn: boolean | null) {
  menuItem?.classList.toggle('visible', isQuestionManagerOn !== null);
  menuItem?.setAttribute('aria-checked', String(isQuestionManagerOn === true));
  if (isQuestionManagerOn === null) {
    delete card.dataset.questionManager;
    return;
  }
  card.dataset.questionManager = isQuestionManagerOn ? 'on' : 'off';
}

export function setSessionQuestionManager(sessionId: unknown, isQuestionManagerOn: boolean | null) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  paintQuestionManager(ui.card, ui.sessionMenu.querySelector('.overflow-question-manager'), isQuestionManagerOn);
}

const headerByCard = new WeakMap<HTMLElement, HTMLElement>();

export function queryCardPart(card: HTMLElement, selector: string): HTMLElement | null {
  return card.querySelector<HTMLElement>(selector) ?? headerByCard.get(card)?.querySelector<HTMLElement>(selector) ?? null;
}

export function buildCardDOM(sessionId: string, sessionName: string, initialState: string, options: CardOptions = {}) {
  const state = initialState || STATES.INITIALIZING;
  const card = el('div', 'session-card');
  card.dataset.id = sessionId;
  card.dataset.session = sessionName;
  card.dataset.state = state;
  if (options.skipPerms) card.dataset.skipPerms = '';
  if (options.saneYolo) card.dataset.saneYolo = '';
  if (options.worktree) card.dataset.worktree = '';
  if (options.workspace) card.dataset.workspace = '';
  if (options.ephemeral) card.dataset.ephemeral = '';
  if (options.accountId) card.dataset.accountId = options.accountId;
  if (options.path) card.dataset.path = String(options.path);

  const header = el('div', 'session-card-header');

  const agentMarkEl = el('span', 'agent-mark session-agent-mark');
  agentMarkEl.setAttribute('aria-hidden', 'true');
  agentMarkEl.hidden = true;
  const nameHost = el('span', 'session-title-host');
  const nameField = mountSessionName(nameHost, sessionName, {
    className: 'session-name',
    onSelect: () => setSelectedId(sessionId),
    beginEdit: () => beginRename(sessionId, { returnsFocusToTerminal: true }),
  });
  const titleHost = el('span', 'session-title-host');
  const titleField = mountTaskTitle(titleHost, options.taskTitle ?? null, { className: 'session-task-title', beginEdit: () => beginTitleEdit(sessionId) });

  const actions = el('div', 'session-actions');

  const sessionMenuWrap = el('div', 'session-overflow');
  const btnSessionMenu = menuButton({ label: 'Session actions', action: 'session-menu' });
  const sessionMenu = el('div', 'popup-menu session-overflow-menu');
  sessionMenu.id = `session-menu-${sessionId}`;
  sessionMenu.hidden = true;
  btnSessionMenu.setAttribute('aria-controls', sessionMenu.id);

  const btnRestart = buildMenuItem('Restart', 'overflow-restart', { tone: 'warning' });
  btnRestart.setAttribute('aria-haspopup', 'dialog');
  const btnWorkspaceRepos = buildMenuItem('Edit repositories', 'overflow-workspace-repos');
  const btnLinkPr = buildMenuItem('Pull requests', 'overflow-link-pr visible');
  btnLinkPr.setAttribute('aria-haspopup', 'dialog');
  btnLinkPr.onclick = () => showLinkPullRequestDialog({ sessionId, paintLinkedPrs: (list) => paintLinkedPrs?.(list, sessionId) });
  const btnWakes = buildMenuItem('Wakes', 'overflow-wakes');
  btnWakes.setAttribute('aria-haspopup', 'dialog');
  btnWakes.onclick = () => openSessionWakes(sessionId);
  const btnChatView = buildMenuItem('Chat view', 'overflow-chat-view', { role: 'menuitemcheckbox', checked: false });
  btnChatView.onclick = () => toggleSessionPage(CHAT_PAGE_ID, sessionId);
  const paintMenuItems = () => {
    btnChatView.classList.toggle('visible', canOpenSessionPage(CHAT_PAGE_ID, sessionId));
    btnChatView.setAttribute('aria-checked', String(isSessionPageOpen(CHAT_PAGE_ID, sessionId)));
    btnWakes.classList.toggle('visible', hasPendingWakes(sessionId));
    btnSwitchModelMenuItem.classList.toggle('visible', canSwitchSessionModel(sessionId));
  };
  btnSessionMenu.onclick = paintMenuItems;
  btnSessionMenu.onkeydown = paintMenuItems;
  const btnQuestionManager = buildMenuItem('Question manager', 'overflow-question-manager');
  btnQuestionManager.setAttribute('role', 'menuitemcheckbox');
  paintQuestionManager(card, btnQuestionManager, options.isQuestionManagerOn ?? null);
  btnQuestionManager.onclick = () => { void showSessionActionFailure(sessionId, setSessionQuestionManagerAction({ id: sessionId, isOn: sessionQuestionManagerOf(card) !== true })); };
  const btnSwitchAccountMenuItem = buildMenuItem('Switch account', 'overflow-switch-account');
  btnSwitchAccountMenuItem.setAttribute('aria-haspopup', 'dialog');
  btnSwitchAccountMenuItem.onclick = () => openSwitchAccountDialog(sessionId);
  const btnSwitchModelMenuItem = buildMenuItem('Change model', 'overflow-switch-model');
  btnSwitchModelMenuItem.setAttribute('aria-haspopup', 'dialog');
  btnSwitchModelMenuItem.onclick = () => openSwitchModelDialog(sessionId);
  const btnSnooze = buildMenuItem('Snooze', 'overflow-snooze');
  btnSnooze.onclick = () => snoozeSession(sessionId);
  const btnDebug = buildMenuItem('Debug state', 'overflow-debug');
  const btnTrace = buildMenuItem('Trace', 'overflow-trace');
  sessionMenu.append(btnChatView, btnWorkspaceRepos, btnWakes, btnQuestionManager, btnLinkPr, btnSwitchAccountMenuItem, btnSwitchModelMenuItem, btnDebug, btnTrace, btnSnooze, btnRestart);
  sessionMenuWrap.append(btnSessionMenu, sessionMenu);

  const btnRemove = button({ variant: 'icon', size: 'small', label: 'Remove session', icon: createLineIcon(CLOSE_ICON_PATH), action: 'remove-session' });
  const btnRemoveMenuItem = buildMenuItem('Remove session', 'overflow-remove visible', { tone: 'danger' });
  btnRemoveMenuItem.onclick = () => btnRemove.click();
  const removeDivider = el('div', 'menu-divider');
  removeDivider.setAttribute('role', 'separator');
  sessionMenu.append(removeDivider, btnRemoveMenuItem);

  actions.append(sessionMenuWrap);
  const tags = el('div', 'session-card-tags');
  const wakeChipSlot = el('span', 'session-wake-chip-slot');
  wakeChipSlot.dataset.wakeChipFor = sessionId;
  const closeWakeChip = mountWakeChip(wakeChipSlot, { readNextWakeText: () => nextWakeTextOf(sessionId), openWakes: () => openSessionWakes(sessionId) });
  const accountChip = el('span', 'session-account');
  accountChip.hidden = true;
  const btnSwitchAccount = button({ variant: 'icon', size: 'small', label: 'Switch account', icon: createLineIcon(SWITCH_ICON_PATH), action: 'switch-account', hidden: true });
  btnSwitchAccount.classList.add('session-account-switch');
  btnSwitchAccount.setAttribute('aria-haspopup', 'dialog');
  btnSwitchAccount.onclick = () => openSwitchAccountDialog(sessionId);
  tags.append(wakeChipSlot, accountChip, btnSwitchAccount);
  const ownershipEl = el('span', 'session-ownership');
  ownershipEl.hidden = true;
  header.append(agentMarkEl, nameHost, titleHost, ownershipEl, tags, actions);

  const termWrap = el('div', 'terminal-wrap');

  card.append(header, termWrap);
  headerByCard.set(card, header);

  const closeHeaderIslands = () => {
    nameField.close();
    titleField.close();
    closeWakeChip();
  };

  return { card, header, nameEl: nameHost, nameField, titleField, closeHeaderIslands, btnRestart, btnSessionMenu, btnWorkspaceRepos, tags, btnTrace, btnRemove, btnDebug, sessionMenu, termWrap };
}

export function paintCardOwnership(card: HTMLElement, ownershipText: string | null) {
  const ownershipEl = queryCardPart(card, '.session-ownership');
  if (!ownershipEl) return;
  writeTextIfChanged(ownershipEl, ownershipText ?? '');
  writeHiddenIfChanged(ownershipEl, ownershipText === null);
}
