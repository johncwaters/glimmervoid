import { Show, createEffect, createMemo, createSignal } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import type { Pane } from '#shared/contracts/focus-layout.ts';
import { ownerIdOf } from '#shared/parent-link.ts';
import { STATES } from '#shared/states.ts';
import { describeOwnership } from './attention-core.ts';
import { stateChip } from './dom-helpers.ts';
import { createPrStatusIcon } from './github/pr-status-icon.ts';
import { removeActionLabel, SHELL_AGENT_ID } from './session-card/agent-core.ts';
import { paintAgentMark } from './session-card/agent-mark.ts';
import { paintCardOwnership } from './session-card/card-dom.ts';
import { attentionTally, sessionName, sessionUIs } from './session-card/card-registry.ts';
import type { SessionUi } from './session-card/card-registry.ts';
import { sessionElapsedText } from './session-card/session-tick.ts';
import { CLOSING_ROW_STATE, CONFIRM_REMOVE_ROW_STATE, SESSION_CLOSE_UNDO_WINDOW_MS, armedRemovalReason, confirmArmedRemoval, keepArmedSession, pendingCloseStartedAt } from './session-actions.ts';
import { closeStartedAtOf, confirmKeyAction, linksWithoutSplitBoard, mergeSignals, promptStatusLabel, removalReasonOf, sessionRowClassName, sessionRowDisplay, shouldKeepWhenFocusLeaves } from './session-row/core/session-row-core.ts';
import type { SessionRowFacts, SessionRowGlyphIcon } from './session-row/core/session-row-core.ts';
import { onSessionRowSignals, signalsFromSlot } from './session-row/session-row-signals.ts';
import { createSignal as createSignalBadge, paintSignalLine } from './signal.ts';
import type { ActivatableSignal } from './signal.ts';
import { paintStatusIcon } from './status-icon.ts';
import { writeDataIfChanged, writeTextIfChanged } from './status-paint.ts';
import { CLOSE_ICON_PATH, createLineIcon } from './svg-dom.ts';
import { Button } from './ui/Button.tsx';
import { Pressable } from './ui/Pressable.tsx';
import { trapTabWithin } from './ui/modal-state.ts';
import { createSyncedSignal } from './ui/store-signal.ts';
import { resetClockText } from './usage-limit-text.ts';

interface SessionRowSplitMember {
  id: string;
  title: string;
}

export interface SessionRowSplit {
  board: SessionRowSplitMember | null;
  shell: SessionRowSplitMember | null;
  activePane: Pane | null;
}

export interface SessionRowSource {
  variant: 'session';
  sessionId: string;
  ui: SessionUi;
  state: string;
  name: string;
  mergeStatus: string;
  attentionPosition: number | null;
}

interface BoardRowView {
  variant: 'board';
  key: string;
  boardId: string;
  title: string;
  connectedSessionName: string | null;
  deleteStartedAt: number | null;
  isFocused: boolean;
  isViewed: boolean;
}

interface PillRowView {
  variant: 'pill';
  key: string;
  sessionId: string;
  name: string;
  ui: SessionUi | undefined;
}

interface SessionEntryView {
  variant: 'session';
  key: string;
  source: SessionRowSource;
  isFocused: boolean;
  rail: { isViewed: boolean } | null;
  split: SessionRowSplit | null;
}

export type SessionRowView = SessionEntryView | BoardRowView | PillRowView;

type SessionRowProps = {
  view: SessionRowView;
  itemTag?: 'li' | 'div';
  isTabStop?: boolean;
  isNameRepeatingGroup?: boolean;
  onPress: (event: MouseEvent) => void;
  onRemove?: () => void;
  onUndoRemove?: () => void;
  rowRef?: (row: HTMLButtonElement) => void;
  itemRef?: (item: HTMLElement) => void;
};

type SignalPaint = { sessionId: string; mergeStatus: string; splitBoardId: string | null; notice: number; isLinksRevealed: boolean };
type SessionPartsPaint = { agentId: string | null; activity: string; elapsedText: string; card: HTMLElement; ownershipText: string | null };

const FOCUSED_LINK_LIMIT = 5;
const rowSignalNotices = createSyncedSignal(0);
onSessionRowSignals(() => { rowSignalNotices.update((count) => count + 1); });

function ownershipTextOf(ui: SessionUi): string | null {
  const ownerId = ownerIdOf(ui.parent);
  const ownerUi = ownerId ? sessionUIs.get(ownerId) : undefined;
  const ownedCount = attentionTally.ownedCountByOwnerId.get(ui.card.dataset.id ?? '') ?? 0;
  return describeOwnership({ ownerName: ownerUi ? sessionName(ownerUi) : null, ownedCount });
}

function isOwnedSession(ui: SessionUi): boolean {
  const ownerId = ownerIdOf(ui.parent);
  return ownerId !== null && sessionUIs.has(ownerId);
}

function sessionFactsOf(source: SessionRowSource, isSplit: boolean): SessionRowFacts {
  const { sessionId, ui, state, name, attentionPosition } = source;
  const usageLimit = ui.usageLimit ?? null;
  return {
    variant: 'session',
    name,
    taskTitle: ui.taskTitle,
    isSplit,
    isShell: ui.agent === SHELL_AGENT_ID,
    state,
    chip: stateChip(state, ui.awaitingBackgroundTasks),
    promptLabel: promptStatusLabel(ui.pendingPromptKind, usageLimit === null ? null : () => resetClockText(usageLimit.resetsAtMs)),
    pendingPromptKind: ui.pendingPromptKind,
    ownershipText: ownershipTextOf(ui),
    attentionPosition,
    removalReason: removalReasonOf(state, CONFIRM_REMOVE_ROW_STATE, () => armedRemovalReason(sessionId)),
    closeStartedAt: closeStartedAtOf(state, CLOSING_ROW_STATE, () => pendingCloseStartedAt(sessionId)),
  };
}

function pillFactsOf(view: PillRowView): SessionRowFacts {
  const state = view.ui?.currentState || STATES.DORMANT;
  const pendingPromptKind = view.ui?.pendingPromptKind ?? null;
  return { variant: 'pill', name: view.name, state, chip: stateChip(state, view.ui?.awaitingBackgroundTasks), promptLabel: promptStatusLabel(pendingPromptKind, null), pendingPromptKind };
}

function rowFactsOf(input: SessionRowSource | BoardRowView | PillRowView, isSplit: boolean): SessionRowFacts {
  if (input.variant === 'session') return sessionFactsOf(input, isSplit);
  if (input.variant === 'pill') return pillFactsOf(input);
  return { variant: 'board', title: input.title, connectedSessionName: input.connectedSessionName, deleteStartedAt: input.deleteStartedAt };
}

function paintGlyph(glyph: HTMLElement, icon: SessionRowGlyphIcon): void {
  if (icon !== 'board') {
    paintStatusIcon(glyph, icon);
    return;
  }
  if (!glyph.firstChild) glyph.append(createPrStatusIcon('board'));
}

function buildLinkListItem(signal: ActivatableSignal): HTMLElement {
  const item = createSignalBadge({ ...signal, text: signal.detailText ?? signal.text }, { ...signal, className: `${signal.className ?? ''} session-row-link-item`.trim() });
  const stateText = signal.stateText;
  if (stateText) item.append((<span class="session-row-link-state">{stateText}</span>) as HTMLElement);
  return item;
}

function paintRowSignals(statusSlot: HTMLElement, linksSlot: HTMLElement, paint: SignalPaint, revealLinks: () => void): void {
  paintSignalLine(statusSlot, [...mergeSignals(paint.mergeStatus), ...signalsFromSlot(paint.sessionId, 'status')]);
  const links = linksWithoutSplitBoard(signalsFromSlot(paint.sessionId, 'links'), paint.splitBoardId);
  const lineOptions = paint.isLinksRevealed
    ? { visibleCount: links.length, variant: 'revealed' }
    : { visibleCount: FOCUSED_LINK_LIMIT, variant: 'expanded', onRevealOverflow: revealLinks };
  paintSignalLine(linksSlot, links, buildLinkListItem, lineOptions);
}

function paintSessionParts(row: HTMLElement, agentMark: HTMLElement, elapsed: HTMLElement, paint: SessionPartsPaint): void {
  paintAgentMark(agentMark, paint.agentId);
  writeDataIfChanged(row, 'activity', paint.activity);
  writeTextIfChanged(elapsed, paint.elapsedText);
  paintCardOwnership(paint.card, paint.ownershipText);
}

export function SessionRow(props: SessionRowProps): JSX.Element {
  const [isLinksRevealed, setLinksRevealed] = createSignal(false);
  let rowElement!: HTMLButtonElement;
  let itemElement!: HTMLElement;
  let glyphElement!: HTMLSpanElement;
  let agentMarkElement!: HTMLSpanElement;
  let statusSignalsElement!: HTMLSpanElement;
  let linksElement!: HTMLSpanElement;
  let elapsedElement!: HTMLSpanElement;
  let countdownElement!: HTMLSpanElement;
  let confirmElement!: HTMLFieldSetElement;
  let keepButton!: HTMLButtonElement;

  const source = createMemo(() => (props.view.variant === 'session' ? props.view.source : null));
  const sessionId = () => source()?.sessionId ?? null;
  const railPlacement = () => (props.view.variant === 'session' ? props.view.rail : null);
  const isRailRow = () => props.view.variant === 'board' || railPlacement() !== null;
  const split = () => (props.view.variant === 'session' ? props.view.split : null);
  const splitBoard = () => split()?.board ?? null;
  const splitShell = () => split()?.shell ?? null;
  const isSplit = createMemo(() => splitBoard() !== null || splitShell() !== null);
  const splitBoardId = createMemo(() => splitBoard()?.id ?? null);
  const factsInput = createMemo(() => (props.view.variant === 'session' ? props.view.source : props.view));
  const facts = createMemo(() => rowFactsOf(factsInput(), isSplit()));
  const display = createMemo(() => sessionRowDisplay(facts()));
  const glyphIcon = createMemo(() => display().glyphIcon);
  const isRemovalArmed = createMemo(() => display().isRemovalArmed);
  const closeStartedAt = createMemo(() => display().closeStartedAt);
  const isOwned = () => {
    const current = source();
    return current !== null && isOwnedSession(current.ui);
  };
  const isCurrentlyArmed = () => sessionId() !== null && armedRemovalReason(sessionId() ?? '') !== null;

  const sessionParts = createMemo((): SessionPartsPaint | null => {
    const current = source();
    const currentFacts = facts();
    if (!current || currentFacts.variant !== 'session') return null;
    return { agentId: current.ui.agent ?? null, activity: current.ui._activity || '', elapsedText: sessionElapsedText(current.ui), card: current.ui.card, ownershipText: currentFacts.ownershipText };
  });

  const signalPaint = (): SignalPaint | null => {
    const current = source();
    return current && { sessionId: current.sessionId, mergeStatus: current.mergeStatus, splitBoardId: splitBoardId(), notice: rowSignalNotices.read(), isLinksRevealed: isLinksRevealed() };
  };

  createEffect(glyphIcon, (icon) => { paintGlyph(glyphElement, icon); });
  createEffect(sessionParts, (paint) => { if (paint) paintSessionParts(rowElement, agentMarkElement, elapsedElement, paint); });
  createEffect(signalPaint, (paint) => { if (paint) paintRowSignals(statusSignalsElement, linksElement, paint, () => setLinksRevealed(true)); });
  createEffect(isRemovalArmed, (isArmed) => {
    if (!isArmed) return;
    itemElement.scrollIntoView({ block: 'nearest' });
    keepButton.focus({ preventScroll: true, focusVisible: true });
  });
  createEffect(closeStartedAt, (startedAt) => {
    if (startedAt === null) return;
    const drain = countdownElement.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: SESSION_CLOSE_UNDO_WINDOW_MS, fill: 'forwards' });
    drain.startTime = startedAt;
    return () => drain.cancel();
  });

  let isPressInItemPending = false;
  const notePressInItem = () => {
    isPressInItemPending = true;
    window.setTimeout(() => { isPressInItemPending = false; });
  };

  const keepWhenFocusLeaves = (event: FocusEvent) => {
    const isFocusMovingInItem = event.relatedTarget instanceof Node && itemElement.contains(event.relatedTarget);
    const isFocusStayingInItem = isFocusMovingInItem || (event.relatedTarget === null && isPressInItemPending);
    const isPageLosingFocus = event.relatedTarget === null && !document.hasFocus();
    if (shouldKeepWhenFocusLeaves(isCurrentlyArmed(), isFocusStayingInItem, isPageLosingFocus)) keepArmedSession(sessionId() ?? '');
  };

  const onConfirmKeyDown = (event: KeyboardEvent) => {
    const action = confirmKeyAction(event.key, isCurrentlyArmed());
    if (action === 'trap-tab') trapTabWithin(confirmElement, event);
    if (action !== 'keep') return;
    event.preventDefault();
    event.stopPropagation();
    keepArmedSession(sessionId() ?? '');
  };

  const rowButton = (
    <Pressable
      ref={(element) => { rowElement = element; props.rowRef?.(element); }}
      class={sessionRowClassName(props.view.variant === 'pill', props.view.variant !== 'pill' && props.view.isFocused)}
      data-id={sessionId() ?? undefined}
      data-board-id={props.view.variant === 'board' ? props.view.boardId : undefined}
      data-session-id={props.view.variant === 'pill' ? props.view.sessionId : undefined}
      role={railPlacement() ? 'option' : undefined}
      draggable={isRailRow() ? 'true' : undefined}
      tabindex={railPlacement() ? (props.isTabStop ? '0' : '-1') : undefined}
      aria-selected={railPlacement() ? (props.isTabStop ? 'true' : 'false') : undefined}
      data-shell={facts().variant === 'session' && display().glyphIcon === 'shell' ? '' : undefined}
      data-board={props.view.variant === 'board' ? '' : undefined}
      data-state={display().state}
      data-prompt={display().prompt}
      data-monitoring={display().isMonitoring ? '' : undefined}
      data-merge={source()?.mergeStatus}
      data-attention-head={display().isAttentionHead ? '' : undefined}
      aria-label={display().accessibleLabel}
      data-split={isSplit() ? '' : undefined}
      data-active-pane={split()?.activePane ?? undefined}
      data-split-board-id={splitBoardId() ?? undefined}
      onClick={(event) => props.onPress(event)}
    >
      <span ref={(element) => { glyphElement = element; }} class="session-row-glyph" aria-hidden="true" />
      <span class="session-row-main">
        <span class="session-row-title" data-member={isSplit() ? 'terminal' : undefined} data-repeats-group={props.isNameRepeatingGroup ? '' : undefined}>
          <span ref={(element) => { agentMarkElement = element; }} class="agent-mark session-row-agent" aria-hidden="true" hidden />
          <span class="session-row-name">{display().title}</span>
        </span>
        <Show when={splitBoard()}>
          {(member) => (
            <span class="session-row-split-member" data-member="board" data-member-id={member().id}>
              {createPrStatusIcon('board')}
              <span class="session-row-split-member-title">{member().title}</span>
            </span>
          )}
        </Show>
        <Show when={splitShell()}>
          {(member) => {
            let shellIconElement!: HTMLSpanElement;
            createEffect(() => member().id, () => { paintStatusIcon(shellIconElement, 'shell'); });
            return (
              <span class="session-row-split-member" data-member="shell" data-member-id={member().id}>
                <span ref={(element) => { shellIconElement = element; }} class="session-row-split-member-icon" />
                <span class="session-row-split-member-title">{member().title}</span>
              </span>
            );
          }}
        </Show>
        <span class="session-row-task" hidden={display().isTaskHidden}>{display().task}</span>
        <span class="session-row-meta">
          <span class="session-row-label">{display().statusLabel}</span>
          <span ref={(element) => { statusSignalsElement = element; }} class="session-row-signals" hidden />
        </span>
        <span ref={(element) => { linksElement = element; }} class="session-row-links" hidden data-links-revealed={isLinksRevealed() ? '' : undefined} />
      </span>
      <span ref={(element) => { elapsedElement = element; }} class="session-row-elapsed" aria-hidden="true" />
      <span class="session-row-attention-tab" aria-hidden="true" hidden={display().isAttentionTabHidden}>{display().attentionTab}</span>
    </Pressable>
  );

  return (
    <Show when={props.view.variant !== 'pill'} fallback={rowButton}>
      <Dynamic
        component={props.itemTag ?? 'div'}
        ref={(element: HTMLElement) => { itemElement = element; props.itemRef?.(element); }}
        class="session-row-item"
        role={railPlacement() ? 'presentation' : undefined}
        data-board-node={props.view.variant === 'board' ? props.view.boardId : undefined}
        data-viewed={props.view.variant === 'board' ? String(props.view.isViewed) : railPlacement() ? String(railPlacement()?.isViewed) : undefined}
        data-owned={isOwned() ? '' : undefined}
        data-closing={closeStartedAt() !== null ? '' : undefined}
        onFocusOut={keepWhenFocusLeaves}
        onMouseDown={notePressInItem}
      >
        {rowButton}
        <Pressable
          class="ui-button"
          data-variant="icon"
          data-size="small"
          data-action="remove-session"
          aria-label={source() ? removeActionLabel(source()?.ui.agent ?? null) : 'Remove board'}
          tabindex={isRailRow() ? '-1' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            props.onRemove?.();
          }}
        >
          {createLineIcon(CLOSE_ICON_PATH)}
        </Pressable>
        <Button variant="primary" size="small" label="Undo" action="undo-remove" onClick={(event) => {
          event.stopPropagation();
          props.onUndoRemove?.();
        }} />
        <span ref={(element) => { countdownElement = element; }} class="session-row-close-countdown" aria-hidden="true" />
        <fieldset ref={(element) => { confirmElement = element; }} class="session-row-confirm" aria-label="Confirm remove session" onKeyDown={onConfirmKeyDown}>
          <span class="session-row-confirm-name">{display().confirmName}</span>
          <p class="session-row-confirm-reason">{display().confirmReason}</p>
          <div class="session-row-confirm-actions">
            <Button variant="danger" size="small" label="Remove" action="confirm-remove-session" onClick={(event) => {
              event.stopPropagation();
              confirmArmedRemoval(sessionId() ?? '');
            }} />
            <Button variant="secondary" size="small" label="Keep" action="keep-session" ref={(element) => { keepButton = element; }} onClick={(event) => {
              event.stopPropagation();
              keepArmedSession(sessionId() ?? '');
            }} />
          </div>
        </fieldset>
      </Dynamic>
    </Show>
  );
}
