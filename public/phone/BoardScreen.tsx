import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { RosterGroupHeader } from '../focus-view/RosterGroupHeader.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';
import { SessionRow } from '../SessionRow.tsx';
import type { SessionRowView } from '../SessionRow.tsx';

type BoardGroupView = { header: RosterGroupHeaderModel; items: SessionRowView[] };

type BoardRowEvents = {
  onPress: (sessionId: string) => void;
  onRemove: (sessionId: string) => void;
  onUndoRemove: (sessionId: string) => void;
  onRowMounted: (sessionId: string, row: HTMLButtonElement) => void;
  onItemMounted: (sessionId: string, item: HTMLElement) => void;
};

type BoardViewState = { groups: BoardGroupView[]; isFirstRun: boolean };

type BoardScreenProps = {
  state: ReturnType<typeof createSyncedSignal<BoardViewState>>;
  attentionBanner: HTMLElement;
  onAdd: (path: string | undefined, label: string | undefined) => void;
  rows: BoardRowEvents;
};

function withSessionIdOf(view: SessionRowView, act: (sessionId: string) => void): void {
  if (view.variant === 'session') act(view.source.sessionId);
}

type BoardScreenSlots = { screen: HTMLElement; topBar: HTMLElement; list: HTMLElement; empty: HTMLElement };

function BoardScreen(props: BoardScreenProps & { slots: Partial<BoardScreenSlots> }): JSX.Element {
  const groups = () => props.state.read().groups;
  const hasGroups = () => groups().length > 0;
  const isFirstRun = () => props.state.read().isFirstRun;
  return (
    <>
      <header ref={(element) => { props.slots.topBar = element; }} class="phone-topbar" />
      <div ref={(element) => { props.slots.list = element; }} class="phone-board-list" hidden={!hasGroups()}>
        <For each={groups()} keyed={(group) => group.header.key}>
          {(group) => (
            <section class="phone-board-group">
              <RosterGroupHeader group={group().header} onAdd={props.onAdd} />
              <ul class="phone-board-group-rows" aria-label={`${group().header.label} sessions`}>
                <For each={group().items} keyed={(view) => view.key}>
                  {(view) => (
                    <SessionRow
                      view={view()}
                      itemTag="li"
                      onPress={() => withSessionIdOf(view(), props.rows.onPress)}
                      onRemove={() => withSessionIdOf(view(), props.rows.onRemove)}
                      onUndoRemove={() => withSessionIdOf(view(), props.rows.onUndoRemove)}
                      rowRef={(row) => withSessionIdOf(view(), (sessionId) => props.rows.onRowMounted(sessionId, row))}
                      itemRef={(item) => withSessionIdOf(view(), (sessionId) => props.rows.onItemMounted(sessionId, item))}
                    />
                  )}
                </For>
              </ul>
            </section>
          )}
        </For>
      </div>
      <div ref={(element) => { props.slots.empty = element; }} class="phone-empty" hidden={hasGroups()}>
        <p class="phone-empty-title" hidden={isFirstRun()}>No sessions</p>
        <p class="phone-empty-desc" hidden={isFirstRun()}>Spawn a session to start watching.</p>
      </div>
      {props.attentionBanner}
    </>
  );
}

export function mountBoardScreen(props: BoardScreenProps): BoardScreenSlots {
  const screen = (<div class="phone-board" />) as HTMLDivElement;
  const slots: Partial<BoardScreenSlots> = { screen };
  mountIsland(screen, () => <BoardScreen {...props} slots={slots} />, { lifecycleHost: document.documentElement });
  return slots as BoardScreenSlots;
}

export type { BoardViewState };
