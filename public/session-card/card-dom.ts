import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { pullRequestKeyFromReference } from '#shared/contracts/control-messages.ts';
import { STATES } from '#shared/states.ts';
import linkSessionPrAction from '../state/actions/link-session-pr.ts';
import setSessionQuestionManagerAction from '../state/actions/set-session-question-manager.ts';
import snoozeSessionAction from '../state/actions/snooze-session.ts';
import { showSessionActionFailure } from './card-actions.ts';
import { el } from '../dom-helpers.ts';
import { textInput } from '../ui/text-input.ts';
import { buildMenuItem } from '../ui/popup-menu.ts';
import { CLOSE_ICON_PATH, SWITCH_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { openSwitchAccountDialog } from './card-account.ts';
import { canSwitchSessionModel, openSwitchModelDialog } from './card-model.ts';
import type { CardOptions } from './card-options-core.ts';
import { buildDialogShell, openConfirmDialog } from './modal.ts';
import { findSessionUi } from './card-registry.ts';
import { paintTaskTitle } from './card-titles.ts';
import { hasPendingWakes, openSessionWakes, paintWakeChip } from './session-wakes.ts';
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
  const nameEl = el('span', 'session-name', sessionName);
  nameEl.tabIndex = 0;
  const taskTitleEl = el('span', 'session-task-title');
  paintTaskTitle(taskTitleEl, options.taskTitle);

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
  btnLinkPr.onclick = () => openLinkPullRequestDialog(sessionId);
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

  const btnDocs = button({ variant: 'quiet', size: 'small', label: 'Docs', action: 'open-docs', hidden: true });


  actions.append(sessionMenuWrap);
  const tags = el('div', 'session-card-tags');
  const wakeChipSlot = el('span', 'session-wake-chip-slot');
  paintWakeChip(wakeChipSlot, sessionId);
  const accountChip = el('span', 'session-account');
  accountChip.hidden = true;
  const btnSwitchAccount = button({ variant: 'icon', size: 'small', label: 'Switch account', icon: createLineIcon(SWITCH_ICON_PATH), action: 'switch-account', hidden: true });
  btnSwitchAccount.classList.add('session-account-switch');
  btnSwitchAccount.setAttribute('aria-haspopup', 'dialog');
  btnSwitchAccount.onclick = () => openSwitchAccountDialog(sessionId);
  tags.append(wakeChipSlot, accountChip, btnSwitchAccount);
  const ownershipEl = el('span', 'session-ownership');
  ownershipEl.hidden = true;
  header.append(agentMarkEl, nameEl, taskTitleEl, ownershipEl, tags, actions);

  const termWrap = el('div', 'terminal-wrap');

  card.append(header, termWrap);
  headerByCard.set(card, header);

  return { card, header, nameEl, taskTitleEl, btnRestart, btnSessionMenu, btnWorkspaceRepos, tags, btnTrace, btnRemove, btnDocs, btnDebug, sessionMenu, termWrap };
}

function openLinkPullRequestDialog(sessionId: string) {
  const { dialog, close, actions, btnCancel } = buildDialogShell({ title: 'Pull requests', cancelLabel: 'Done' });
  const hint = el('p', 'dialog-message', 'Link one by pasting a GitHub pull request URL or owner/repo#number.');
  const input = textInput({ placeholder: 'owner/repo#123', label: 'Pull request URL or owner/repo#number' });
  const errorEl = el('div', 'dialog-error');
  errorEl.setAttribute('role', 'alert');
  const linkedPrsEl = el('ul', 'linked-pr-rows');
  linkedPrsEl.setAttribute('aria-label', 'Linked pull requests');
  linkedPrsEl.hidden = true;
  paintLinkedPrs?.(linkedPrsEl, sessionId);
  const btnLink = button({ variant: 'primary', label: 'Link' });
  actions.append(btnLink);
  dialog.append(linkedPrsEl, hint, input, errorEl, actions);

  function submitLink() {
    const pullRequestKey = pullRequestKeyFromReference(input.value);
    if (!pullRequestKey) {
      errorEl.textContent = 'Enter a github.com pull request URL or owner/repo#number.';
      return;
    }
    void showSessionActionFailure(sessionId, linkSessionPrAction({ id: sessionId, key: pullRequestKey }));
    close();
  }

  btnCancel.addEventListener('click', close);
  btnLink.addEventListener('click', submitLink);
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submitLink();
  });
  requestAnimationFrame(() => input.focus());
}

export function paintCardOwnership(card: HTMLElement, ownershipText: string | null) {
  const ownershipEl = queryCardPart(card, '.session-ownership');
  if (!ownershipEl) return;
  writeTextIfChanged(ownershipEl, ownershipText ?? '');
  writeHiddenIfChanged(ownershipEl, ownershipText === null);
}
