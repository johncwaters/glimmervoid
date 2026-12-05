import { Show, createEffect, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { stateChip } from '../dom-helpers.ts';
import { paintAgentMark } from '../session-card/agent-mark.ts';
import { promptStatusLabel } from '../session-row/core/session-row-core.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { BACK_ICON_PATH, BOARDS_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type ShownSessionStatus = {
  state: string;
  awaitingBackgroundTasks: boolean;
  pendingPromptKind: string | null;
  agentId: string | null;
  elapsedText: string;
  limitResetText: string | null;
};

type TerminalChromeState = {
  shownSession: ShownSessionStatus | null;
  keyStatusText: string;
  shownBoardId: string | null;
};

type TerminalScreenProps = {
  state: ReturnType<typeof createSyncedSignal<TerminalChromeState>>;
  pageButtons: HTMLElement;
  keyStrip: HTMLElement;
  onBack: () => void;
  onOpenBoard: (boardId: string) => void;
  onCardSlotFocusChange: () => void;
};

type TerminalScreenSlots = {
  screen: HTMLElement;
  topBar: HTMLElement;
  badge: HTMLElement;
  nameHost: HTMLElement;
  titleHost: HTMLElement;
  actionSlot: HTMLElement;
  cardSlot: HTMLElement;
};

function shownSessionOf(props: TerminalScreenProps): ShownSessionStatus | null {
  return props.state.read().shownSession;
}

function paintBarStatus(topBar: HTMLElement, session: ShownSessionStatus | null, isMonitoring: boolean): void {
  if (!session) {
    topBar.removeAttribute('data-state');
    topBar.removeAttribute('data-prompt');
    topBar.removeAttribute('data-monitoring');
    return;
  }
  topBar.dataset.state = session.state;
  topBar.dataset.prompt = session.pendingPromptKind ?? '';
  topBar.toggleAttribute('data-monitoring', isMonitoring);
}

function TerminalBar(props: TerminalScreenProps & { topBar: HTMLElement; slots: Partial<TerminalScreenSlots> }): JSX.Element {
  const shownSession = () => shownSessionOf(props);
  const chip = createMemo(() => {
    const session = shownSession();
    return session ? stateChip(session.state, session.awaitingBackgroundTasks) : null;
  });
  const statusLabel = () => {
    const session = shownSession();
    if (!session) return '';
    const limitResetText = session.limitResetText;
    return promptStatusLabel(session.pendingPromptKind, limitResetText === null ? null : () => limitResetText) ?? chip()?.label ?? '';
  };
  let glyph: HTMLSpanElement | undefined;
  let agentMark: HTMLSpanElement | undefined;
  createEffect(() => ({ session: shownSession(), isMonitoring: chip()?.isMonitoring === true }), (bar) => { paintBarStatus(props.topBar, bar.session, bar.isMonitoring); });
  createEffect(() => chip()?.icon ?? null, (icon) => {
    if (glyph && icon) paintStatusIcon(glyph, icon);
  });
  createEffect(() => shownSession()?.agentId, (agentId) => {
    if (agentMark && agentId !== undefined) paintAgentMark(agentMark, agentId);
  });
  return (
    <>
      <Button variant="icon" label="Back to board" icon={createLineIcon(BACK_ICON_PATH)} action="back-to-board" onClick={() => props.onBack()} />
      <div class="phone-terminal-identity" hidden={shownSession() === null}>
        <span ref={(element) => { props.slots.titleHost = element; }} class="session-title-host" />
        <span ref={(element) => { props.slots.badge = element; }} class="phone-terminal-badge">
          <span ref={(element) => { glyph = element; }} class="phone-terminal-glyph" aria-hidden="true" />
          <span ref={(element) => { agentMark = element; }} class="agent-mark" aria-hidden="true" hidden />
          <span ref={(element) => { props.slots.nameHost = element; }} class="session-title-host" />
          <span class="phone-terminal-label">{statusLabel()}</span>
          <span class="phone-terminal-elapsed" aria-hidden="true">{shownSession()?.elapsedText ?? ''}</span>
        </span>
      </div>
      <span class="session-page-button" data-slot-held={props.state.read().shownBoardId === null ? '' : undefined}>
        <Button variant="icon" label="Board" icon={createLineIcon(BOARDS_ICON_PATH)} action="open-session-board" onClick={() => {
          const boardId = props.state.read().shownBoardId;
          if (boardId) props.onOpenBoard(boardId);
        }} />
      </span>
      {props.pageButtons}
      <div ref={(element) => { props.slots.actionSlot = element; }} class="phone-terminal-actions" />
    </>
  );
}

function TerminalBody(props: TerminalScreenProps & { topBar: HTMLElement; slots: Partial<TerminalScreenSlots> }): JSX.Element {
  const hasSession = () => shownSessionOf(props) !== null;
  return (
    <>
      {props.topBar}
      <div
        ref={(element) => { props.slots.cardSlot = element; }}
        class="phone-card-slot"
        hidden={!hasSession()}
        onFocusIn={() => props.onCardSlotFocusChange()}
        onFocusOut={() => queueMicrotask(props.onCardSlotFocusChange)}
      />
      <Show when={!hasSession()}>
        <EmptyState title="No session selected" text="Select a session from the board to watch it here." variant="centered" />
      </Show>
      <ActionStatusLine class="phone-key-status m-0 px-3 py-1 text-meta text-state-failed" tone={props.state.read().keyStatusText ? 'error' : null} text={props.state.read().keyStatusText} />
      {props.keyStrip}
    </>
  );
}

export function mountTerminalScreen(props: TerminalScreenProps): TerminalScreenSlots {
  const screen = (<div class="phone-terminal" />) as HTMLDivElement;
  const topBar = (<header class="phone-topbar phone-terminal-bar" />) as HTMLElement;
  const slots: Partial<TerminalScreenSlots> = { screen, topBar };
  mountIsland(topBar, () => <TerminalBar {...props} topBar={topBar} slots={slots} />, { lifecycleHost: document.documentElement });
  mountIsland(screen, () => <TerminalBody {...props} topBar={topBar} slots={slots} />, { lifecycleHost: document.documentElement });
  return slots as TerminalScreenSlots;
}

export type { TerminalChromeState };
