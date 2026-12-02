import type { Pane } from '#shared/contracts/focus-layout.ts';
import { ownerIdOf } from '#shared/parent-link.ts';
import { resetClockText } from './usage-limit-text.ts';
import type { UsageLimit } from '#shared/contracts/session.ts';
import { API_KEY_PROMPT_KIND, SIGN_IN_PROMPT_KIND, RATE_LIMIT_PROMPT_KIND, CHECK_TERMINAL_PROMPT_KIND } from '#shared/states.ts';
import { writeAttributeIfChanged, writeDataIfChanged, writeHiddenIfChanged, writeTextIfChanged } from './status-paint.ts';
import { el, query, stateChip } from './dom-helpers.ts';
import { button } from './ui/button.ts';
import { createPressable } from './ui/pressable.ts';
import { describeOwnership } from './attention-core.ts';
import { paintCardOwnership } from './session-card/card-dom.ts';
import { trapTabWithin } from './ui/modal-state.ts';
import { attentionTally, sessionName, sessionUIs } from './session-card/card-registry.ts';
import { CLOSING_ROW_STATE, CONFIRM_REMOVE_ROW_STATE, SESSION_CLOSE_UNDO_WINDOW_MS, armedRemovalReason, confirmArmedRemoval, keepArmedSession, pendingCloseStartedAt } from './session-actions.ts';
import { paintStatusIcon } from './status-icon.ts';
import type { SessionUi } from './session-card/card-registry.ts';
import { removeActionLabel, SHELL_AGENT_ID } from './session-card/agent-core.ts';
import { sessionElapsedText } from './session-card/session-tick.ts';
import { SIGNAL_TIER } from './signal-core.ts';
import type { Signal } from './signal-core.ts';
import { createSignal, paintSignalLine } from './signal.ts';
import { CLOSE_ICON_PATH, createLineIcon } from './svg-dom.ts';
import { createPrStatusIcon } from './github/pr-status-icon.ts';
import type { ActivatableSignal } from './signal.ts';
import { paintAgentMark } from './session-card/agent-mark.ts';
import { unseenManagerAnswersFor } from './session-card/manager-decisions.ts';

export type SessionRowRefs = ReturnType<typeof buildSessionRow>['refs'];
type SessionRowSignalSource = (sessionId: string) => ActivatableSignal[];
type SessionRowSignalSlot = 'status' | 'links';
const sessionRowSignalSources: { source: SessionRowSignalSource; slot: SessionRowSignalSlot }[] = [];
const FOCUSED_LINK_LIMIT = 5;

const STATUS_LABEL_BY_PROMPT_KIND: Readonly<Record<string, string>> = { plan: 'Plan ready', [SIGN_IN_PROMPT_KIND]: 'Needs sign-in', [API_KEY_PROMPT_KIND]: 'API key refused', [RATE_LIMIT_PROMPT_KIND]: 'Rate limited', [CHECK_TERMINAL_PROMPT_KIND]: 'Check Terminal' };

const MERGE_SIGNALS: Readonly<Record<string, Omit<Signal, 'key'>>> = {
  parked: { text: 'PARKED', look: { icon: 'failed', tone: 'danger' }, tier: SIGNAL_TIER.broken },
  merging: { text: 'MERGING', look: { icon: 'queued', tone: 'wait' }, tier: SIGNAL_TIER.waiting },
};

export function addSessionRowSignalSource(source: SessionRowSignalSource, slot: SessionRowSignalSlot = 'status') {
  sessionRowSignalSources.push({ source, slot });
}

function mergeSignals(mergeStatus: string): ActivatableSignal[] {
  const mergeSignal = MERGE_SIGNALS[mergeStatus];
  return mergeSignal ? [{ ...mergeSignal, key: 'merge' }] : [];
}

function signalsFromSlot(sessionId: string, slot: SessionRowSignalSlot): ActivatableSignal[] {
  return sessionRowSignalSources.filter((registered) => registered.slot === slot).flatMap((registered) => registered.source(sessionId));
}

function buildLinkListItem(signal: ActivatableSignal): HTMLElement {
  const item = createSignal({ ...signal, text: signal.detailText ?? signal.text }, signal);
  item.classList.add('session-row-link-item');
  if (signal.stateText) item.append(el('span', 'session-row-link-state', signal.stateText));
  return item;
}

function paintSessionRowLinks(row: HTMLElement, linksSlot: HTMLElement, sessionId: string) {
  const splitBoardSignalKey = row.dataset.splitBoardId ? `board:${row.dataset.splitBoardId}` : null;
  const links = signalsFromSlot(sessionId, 'links').filter((signal) => signal.key !== splitBoardSignalKey);
  if (linksSlot.hasAttribute('data-links-revealed')) {
    paintSignalLine(linksSlot, links, buildLinkListItem, { visibleCount: links.length, variant: 'revealed' });
    return;
  }
  const revealHiddenLinks = () => {
    linksSlot.setAttribute('data-links-revealed', '');
    paintSessionRowLinks(row, linksSlot, sessionId);
  };
  paintSignalLine(linksSlot, links, buildLinkListItem, { visibleCount: FOCUSED_LINK_LIMIT, variant: 'expanded', onRevealOverflow: revealHiddenLinks });
}

function paintSessionRowSignals(row: HTMLElement) {
  const sessionId = row.dataset.id;
  const statusSlot = row.querySelector<HTMLElement>('.session-row-signals');
  const linksSlot = row.querySelector<HTMLElement>('.session-row-links');
  if (!sessionId || !statusSlot || !linksSlot) return;
  paintSignalLine(statusSlot, [...mergeSignals(row.dataset.merge ?? ''), ...signalsFromSlot(sessionId, 'status')]);
  paintSessionRowLinks(row, linksSlot, sessionId);
}

export function repaintSessionRowSignals() {
  for (const row of document.querySelectorAll<HTMLElement>('.session-row')) paintSessionRowSignals(row);
}

export function repaintSessionRowSignalsFor(sessionId: string) {
  for (const row of document.querySelectorAll<HTMLElement>(`.session-row[data-id="${CSS.escape(sessionId)}"]`)) paintSessionRowSignals(row);
}

export function buildSessionRow(extraClassName = '') {
  const row = createPressable(`session-row ${extraClassName}`.trim());
  row.innerHTML = '<span class="session-row-glyph" aria-hidden="true"></span>'
    + '<span class="session-row-main">'
    + '<span class="session-row-title"><span class="agent-mark session-row-agent" aria-hidden="true" hidden></span><span class="session-row-name"></span></span>'
    + '<span class="session-row-task" hidden></span>'
    + '<span class="session-row-meta">'
    + '<span class="session-row-label"></span>'
    + '<span class="session-row-signals" hidden></span>'
    + '</span>'
    + '<span class="session-row-links" hidden></span>'
    + '</span>'
    + '<span class="session-row-elapsed" aria-hidden="true"></span>'
    + '<span class="session-row-attention-tab" aria-hidden="true" hidden></span>';
  const refs = {
    glyph: query(row, '.session-row-glyph'),
    label: query(row, '.session-row-label'),
    name: query(row, '.session-row-name'),
    agent: query(row, '.session-row-agent'),
    task: query(row, '.session-row-task'),
    signals: query(row, '.session-row-signals'),
    elapsed: query(row, '.session-row-elapsed'),
    attentionTab: query(row, '.session-row-attention-tab'),
  };
  return { row, refs };
}

export function wrapSessionRow(row: HTMLElement, removeLabel: string, onRemove: () => void, onUndoRemove: () => void, itemTag: 'li' | 'div' = 'div') {
  const item = el(itemTag, 'session-row-item');
  const removeButton = button({ variant: 'icon', size: 'small', label: removeLabel, icon: createLineIcon(CLOSE_ICON_PATH), action: 'remove-session', onClick: (event) => {
    event.stopPropagation();
    onRemove();
  } });
  const undoButton = button({ variant: 'primary', size: 'small', label: 'Undo', action: 'undo-remove', onClick: (event) => {
    event.stopPropagation();
    onUndoRemove();
  } });
  const closeCountdown = el('span', 'session-row-close-countdown');
  closeCountdown.setAttribute('aria-hidden', 'true');
  item.append(row, removeButton, undoButton, closeCountdown, buildRemovalConfirm(row));
  return { item, removeButton };
}

function buildRemovalConfirm(row: HTMLElement) {
  const confirm = el('div', 'session-row-confirm');
  confirm.setAttribute('role', 'group');
  confirm.setAttribute('aria-label', 'Confirm remove session');
  const actions = el('div', 'session-row-confirm-actions');
  actions.append(
    button({ variant: 'danger', size: 'small', label: 'Remove', action: 'confirm-remove-session', onClick: (event) => {
      event.stopPropagation();
      if (row.dataset.id) confirmArmedRemoval(row.dataset.id);
    } }),
    button({ variant: 'secondary', size: 'small', label: 'Keep', action: 'keep-session', onClick: (event) => {
      event.stopPropagation();
      if (row.dataset.id) keepArmedSession(row.dataset.id);
    } }),
  );
  confirm.append(el('span', 'session-row-confirm-name'), el('p', 'session-row-confirm-reason'), actions);
  return confirm;
}

const stopKeepListenerByItem = new WeakMap<HTMLElement, () => void>();

function keepWhenLeavingConfirm(item: HTMLElement, sessionId: string) {
  const stopListening = () => {
    window.removeEventListener('pointerdown', onLeavingConfirm, true);
    window.removeEventListener('focusin', onLeavingConfirm, true);
    window.removeEventListener('keydown', onConfirmKeydown, true);
    stopKeepListenerByItem.delete(item);
  };
  const keepSession = () => {
    stopListening();
    keepArmedSession(sessionId);
  };
  const onLeavingConfirm = (event: Event) => {
    if (event.target instanceof Node && item.contains(event.target)) return;
    keepSession();
  };
  const onConfirmKeydown = (event: KeyboardEvent) => {
    const confirm = item.querySelector<HTMLElement>(':scope > .session-row-confirm');
    if (event.key === 'Tab' && confirm?.contains(document.activeElement)) {
      trapTabWithin(confirm, event);
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    keepSession();
  };
  window.addEventListener('pointerdown', onLeavingConfirm, true);
  window.addEventListener('focusin', onLeavingConfirm, true);
  window.addEventListener('keydown', onConfirmKeydown, true);
  stopKeepListenerByItem.set(item, stopListening);
}

function paintRemovalConfirm(row: HTMLElement, state: string, name: string) {
  const item = row.closest<HTMLElement>('.session-row-item');
  const confirm = item?.querySelector<HTMLElement>(':scope > .session-row-confirm');
  if (!item || !confirm) return;
  const sessionId = row.dataset.id;
  const reason = state === CONFIRM_REMOVE_ROW_STATE && sessionId !== undefined ? armedRemovalReason(sessionId) : null;
  writeTextIfChanged(query(confirm, '.session-row-confirm-name'), reason === null ? '' : name);
  writeTextIfChanged(query(confirm, '.session-row-confirm-reason'), reason ?? '');
  if (reason === null || sessionId === undefined) {
    stopKeepListenerByItem.get(item)?.();
    return;
  }
  if (stopKeepListenerByItem.has(item)) return;
  item.scrollIntoView({ block: 'nearest' });
  confirm.querySelector<HTMLButtonElement>('[data-action="keep-session"]')?.focus({ preventScroll: true, focusVisible: true });
  keepWhenLeavingConfirm(item, sessionId);
}

const closeDrainByCountdown = new WeakMap<HTMLElement, Animation>();

function paintCloseCountdown(row: HTMLElement, closeStartedAt: number | null) {
  const item = row.closest<HTMLElement>('.session-row-item');
  if (!item) return;
  item.toggleAttribute('data-closing', closeStartedAt !== null);
  const countdown = item.querySelector<HTMLElement>(':scope > .session-row-close-countdown');
  if (!countdown) return;
  const drain = closeDrainByCountdown.get(countdown);
  if (drain && drain.startTime === closeStartedAt) return;
  drain?.cancel();
  closeDrainByCountdown.delete(countdown);
  if (closeStartedAt === null) return;
  const pinnedDrain = countdown.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: SESSION_CLOSE_UNDO_WINDOW_MS, fill: 'forwards' });
  pinnedDrain.startTime = closeStartedAt;
  closeDrainByCountdown.set(countdown, pinnedDrain);
}

export function promptStatusLabel(pendingPromptKind: string | null, usageLimit: UsageLimit | null): string | undefined {
  if (pendingPromptKind === null) return undefined;
  if (pendingPromptKind === RATE_LIMIT_PROMPT_KIND && usageLimit !== null) return `Limit until ${resetClockText(usageLimit.resetsAtMs)}`;
  return STATUS_LABEL_BY_PROMPT_KIND[pendingPromptKind];
}

export function paintSessionRowStatus(
  row: HTMLElement,
  refs: Pick<SessionRowRefs, 'glyph' | 'label'>,
  state: string,
  awaitingBackgroundTasks = false,
  pendingPromptKind: string | null = null,
  usageLimit: UsageLimit | null = null,
) {
  writeDataIfChanged(row, 'state', state);
  writeDataIfChanged(row, 'prompt', pendingPromptKind ?? '');
  const { icon, label, isMonitoring } = stateChip(state, awaitingBackgroundTasks);
  const statusLabel = promptStatusLabel(pendingPromptKind, usageLimit) ?? label;
  row.toggleAttribute('data-monitoring', isMonitoring);
  paintStatusIcon(refs.glyph, icon);
  writeTextIfChanged(refs.label, statusLabel);
  return statusLabel;
}

const SHELL_LABEL = 'SHELL';

function paintShellRowMark(row: HTMLElement, refs: Pick<SessionRowRefs, 'glyph' | 'label'>) {
  writeDataIfChanged(row, 'state', '');
  writeDataIfChanged(row, 'prompt', '');
  row.removeAttribute('data-monitoring');
  paintStatusIcon(refs.glyph, 'shell');
  writeTextIfChanged(refs.label, SHELL_LABEL);
  return SHELL_LABEL;
}

const BOARD_LABEL = 'BOARD';

const sessionRowNamesByRow = new WeakMap<HTMLElement, { name: string; distinctTaskTitle: string | null }>();

function paintSessionRowNames(row: HTMLElement) {
  const rowNames = sessionRowNamesByRow.get(row);
  if (!rowNames) return;
  const { name, distinctTaskTitle } = rowNames;
  const namesTerminalByTask = row.hasAttribute('data-split') && distinctTaskTitle !== null;
  writeTextIfChanged(query(row, '.session-row-name'), namesTerminalByTask ? distinctTaskTitle : name);
  const taskLine = query(row, '.session-row-task');
  writeTextIfChanged(taskLine, namesTerminalByTask ? name : distinctTaskTitle ?? '');
  writeHiddenIfChanged(taskLine, distinctTaskTitle === null);
}

interface SplitMember {
  id: string;
  title: string;
}

interface SplitMembers {
  board: SplitMember | null;
  shell: SplitMember | null;
}

export function paintSessionRowSplit(row: HTMLElement, members: SplitMembers, activePane: Pane | null) {
  const isSplit = members.board !== null || members.shell !== null;
  row.toggleAttribute('data-split', isSplit);
  writeDataIfChanged(row, 'activePane', activePane ?? '');
  if ((row.dataset.splitBoardId ?? '') !== (members.board?.id ?? '')) {
    writeDataIfChanged(row, 'splitBoardId', members.board?.id ?? '');
    paintSessionRowSignals(row);
  }
  paintSessionRowNames(row);
  if (isSplit) query(row, '.session-row-title').dataset.member = 'terminal';
  paintSplitMember(row, 'board', members.board);
  paintSplitMember(row, 'shell', members.shell);
}

function paintSplitMember(row: HTMLElement, pane: 'board' | 'shell', member: SplitMember | null) {
  const existingMember = row.querySelector<HTMLElement>(`:scope > .session-row-main > .session-row-split-member[data-member="${pane}"]`);
  if (member === null) {
    existingMember?.remove();
    return;
  }
  const memberEl = existingMember ?? buildSplitMember(row, pane);
  writeDataIfChanged(memberEl, 'memberId', member.id);
  writeTextIfChanged(query(memberEl, '.session-row-split-member-title'), member.title);
}

function splitMemberIconOf(pane: 'board' | 'shell'): Element {
  if (pane === 'board') return createPrStatusIcon('board');
  const icon = el('span', 'session-row-split-member-icon');
  paintStatusIcon(icon, 'shell');
  return icon;
}

function buildSplitMember(row: HTMLElement, pane: 'board' | 'shell') {
  const member = el('span', 'session-row-split-member');
  member.dataset.member = pane;
  member.append(splitMemberIconOf(pane), el('span', 'session-row-split-member-title'));
  const boardMember = row.querySelector<HTMLElement>(':scope > .session-row-main > .session-row-split-member[data-member="board"]');
  (pane === 'shell' && boardMember ? boardMember : query(row, '.session-row-title')).after(member);
  return member;
}

export function paintBoardRow(row: HTMLElement, refs: SessionRowRefs, title: string, connectedSessionName: string | null, deleteStartedAt: number | null) {
  writeDataIfChanged(row, 'state', '');
  writeDataIfChanged(row, 'prompt', '');
  row.toggleAttribute('data-board', true);
  if (!refs.glyph.firstChild) refs.glyph.append(createPrStatusIcon('board'));
  writeTextIfChanged(refs.name, title);
  writeTextIfChanged(refs.label, BOARD_LABEL);
  writeTextIfChanged(refs.task, connectedSessionName ?? '');
  writeHiddenIfChanged(refs.task, connectedSessionName === null);
  const accessibleLabel = [title, BOARD_LABEL, connectedSessionName].filter((part) => part !== null).join(', ');
  writeAttributeIfChanged(row, 'aria-label', accessibleLabel);
  paintCloseCountdown(row, deleteStartedAt);
}

function paintRowRemoveLabel(row: HTMLElement, agentId: string | null) {
  const removeButton = row.parentElement?.querySelector<HTMLElement>(':scope > [data-action="remove-session"]');
  if (removeButton) writeAttributeIfChanged(removeButton, 'aria-label', removeActionLabel(agentId));
}

function paintSessionRowMark(row: HTMLElement, refs: SessionRowRefs, ui: SessionUi, state: string) {
  const isShell = ui.agent === SHELL_AGENT_ID;
  row.toggleAttribute('data-shell', isShell);
  paintRowRemoveLabel(row, ui.agent ?? null);
  if (isShell) return paintShellRowMark(row, refs);
  return paintSessionRowStatus(row, refs, state, ui.awaitingBackgroundTasks, ui.pendingPromptKind, ui.usageLimit ?? null);
}

function describeSessionOwnership(ui: SessionUi): string | null {
  const ownerId = ownerIdOf(ui.parent);
  const ownerUi = ownerId ? sessionUIs.get(ownerId) : undefined;
  const ownerName = ownerUi ? sessionName(ownerUi) : null;
  const ownedCount = attentionTally.ownedCountByOwnerId.get(ui.card.dataset.id ?? '') ?? 0;
  return describeOwnership({ ownerName, ownedCount });
}

function paintSessionRowOwnership(row: HTMLElement, ui: SessionUi) {
  const ownershipText = describeSessionOwnership(ui);
  const ownerId = ownerIdOf(ui.parent);
  row.closest<HTMLElement>('.session-row-item')?.toggleAttribute('data-owned', ownerId !== null && sessionUIs.has(ownerId));
  paintCardOwnership(ui.card, ownershipText);
  return ownershipText;
}

function attentionPositionText(attentionPosition: number | null): string | null {
  if (attentionPosition === null) return null;
  return attentionPosition === 1 ? 'next up' : `#${attentionPosition} in line`;
}

function paintSessionRowAttentionTab(row: HTMLElement, attentionTab: HTMLElement, attentionPosition: number | null) {
  writeHiddenIfChanged(attentionTab, attentionPosition === null);
  writeTextIfChanged(attentionTab, attentionPosition === null ? '' : String(attentionPosition));
  row.toggleAttribute('data-attention-head', attentionPosition === 1);
}

export function paintSessionRow(
  row: HTMLElement,
  refs: SessionRowRefs,
  { ui, state, name, mergeStatus, attentionPosition }: { ui: SessionUi; state: string; name: string; mergeStatus: string; attentionPosition: number | null },
) {
  const statusLabel = paintSessionRowMark(row, refs, ui, state);
  paintCloseCountdown(row, state === CLOSING_ROW_STATE && row.dataset.id !== undefined ? pendingCloseStartedAt(row.dataset.id) : null);
  paintRemovalConfirm(row, state, name);
  sessionRowNamesByRow.set(row, { name, distinctTaskTitle: ui.taskTitle && ui.taskTitle !== name ? ui.taskTitle : null });
  paintSessionRowNames(row);
  paintAgentMark(refs.agent, ui.agent ?? null);
  writeDataIfChanged(row, 'merge', mergeStatus);
  paintSessionRowSignals(row);
  writeDataIfChanged(row, 'activity', ui._activity || '');
  writeTextIfChanged(refs.elapsed, sessionElapsedText(ui));
  const ownershipText = paintSessionRowOwnership(row, ui);
  paintSessionRowAttentionTab(row, refs.attentionTab, attentionPosition);
  const hasUnseenAnswer = row.dataset.id !== undefined && unseenManagerAnswersFor(row.dataset.id).length > 0;
  row.toggleAttribute('data-manager-answered', hasUnseenAnswer);
  const accessibleLabel = [name, ui.taskTitle, statusLabel, ownershipText, attentionPositionText(attentionPosition), hasUnseenAnswer ? 'answered for you' : ''].filter(Boolean).join(', ');
  writeAttributeIfChanged(row, 'aria-label', accessibleLabel);
  return statusLabel;
}
