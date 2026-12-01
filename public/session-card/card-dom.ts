import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { STATES } from '#shared/states.ts';
import { el } from '../dom-helpers.ts';
import { openSwitchAccountDialog } from './card-account.ts';
import type { CardOptions } from './card-options-core.ts';
import { mountSessionAccount } from './SessionAccount.tsx';
import { mountSessionMenu } from './SessionMenu.tsx';
import { mountSessionName } from './SessionName.tsx';
import { mountTaskTitle } from './TaskTitle.tsx';
import { mountWakeChip } from './WakeChip.tsx';
import { setSelectedId } from '../review/selection.ts';
import { findSessionUi } from './card-registry.ts';
import { beginRename, beginTitleEdit } from './card-titles.ts';
import { runSessionMenuAction, sessionMenuEntriesOf, writeQuestionManager } from './session-menu.ts';
import { nextWakeTextOf, openSessionWakes } from './session-wakes.ts';

export type { CardOptions };

export function setSessionSaneYolo(sessionId: unknown, saneYolo: boolean) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  if (saneYolo) ui.card.dataset.saneYolo = '';
  if (!saneYolo) delete ui.card.dataset.saneYolo;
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
  writeQuestionManager(card, options.isQuestionManagerOn ?? null);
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

  const menu = mountSessionMenu(actions, {
    readEntries: () => sessionMenuEntriesOf(sessionId),
    run: (action) => runSessionMenuAction(sessionId, action),
  });
  const tags = el('div', 'session-card-tags');
  const wakeChipSlot = el('span', 'session-wake-chip-slot');
  wakeChipSlot.dataset.wakeChipFor = sessionId;
  const closeWakeChip = mountWakeChip(wakeChipSlot, { readNextWakeText: () => nextWakeTextOf(sessionId), openWakes: () => openSessionWakes(sessionId) });
  const accountSlot = el('span', 'session-account-slot');
  const account = mountSessionAccount(accountSlot, () => openSwitchAccountDialog(sessionId));
  tags.append(wakeChipSlot, accountSlot);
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
    account.unmount();
    menu.unmount();
  };

  return { card, nameEl: nameHost, nameField, titleField, menu, account, closeHeaderIslands, tags, termWrap };
}

export function paintCardOwnership(card: HTMLElement, ownershipText: string | null) {
  const ownershipEl = queryCardPart(card, '.session-ownership');
  if (!ownershipEl) return;
  writeTextIfChanged(ownershipEl, ownershipText ?? '');
  writeHiddenIfChanged(ownershipEl, ownershipText === null);
}
