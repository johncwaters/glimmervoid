import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { AddSessionRow } from '../focus-view/AddSessionRow.tsx';
import { RosterGroupHeader } from '../focus-view/RosterGroupHeader.tsx';
import { MachinesGroup } from '../machines/MachinesGroup.tsx';
import { RemoteSessionRow } from '../machines/RemoteSessionRow.tsx';
import type { MachinesGroupModel, RemoteRowView } from '../machines/machines-core.ts';
import { Disclosure } from '../ui/Disclosure.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';
import { EmptyState } from '../ui/EmptyState.tsx';
import { SessionRow } from '../SessionRow.tsx';
import type { SessionRowView } from '../SessionRow.tsx';

type BoardGroupView = { header: RosterGroupHeaderModel; items: (SessionRowView | RemoteRowView)[]; boards: SessionRowView[]; archivedBoards: SessionRowView[] };

type BoardRowEvents = {
  onPress: (view: SessionRowView, event: MouseEvent) => void;
  onRemove: (view: SessionRowView) => void;
  onRemoveRemote: (rowId: string) => void;
  onUndoRemove: (view: SessionRowView) => void;
  onRowMounted: (sessionId: string, row: HTMLButtonElement) => void;
  onItemMounted: (sessionId: string, item: HTMLElement) => void;
  onPressRemote: (rowId: string) => void;
};

type BoardViewState = { groups: BoardGroupView[]; isFirstRun: boolean };

type BoardScreenProps = {
  state: ReturnType<typeof createSyncedSignal<BoardViewState>>;
  readMachines: () => MachinesGroupModel | null;
  attentionBanner: HTMLElement;
  onAdd: (group: RosterGroupHeaderModel) => void;
  rows: BoardRowEvents;
};

function withSessionIdOf(view: SessionRowView, act: (sessionId: string) => void): void {
  if (view.variant === 'session') act(view.source.sessionId);
}

type BoardScreenSlots = { screen: HTMLElement; topBar: HTMLElement; list: HTMLElement; empty: HTMLElement };

function BoardRow(props: { view: SessionRowView; rows: BoardRowEvents }): JSX.Element {
  return (
    <SessionRow
      view={props.view}
      itemTag="li"
      onPress={(event) => props.rows.onPress(props.view, event)}
      onRemove={() => props.rows.onRemove(props.view)}
      onUndoRemove={() => props.rows.onUndoRemove(props.view)}
      rowRef={(row) => withSessionIdOf(props.view, (sessionId) => props.rows.onRowMounted(sessionId, row))}
      itemRef={(item) => withSessionIdOf(props.view, (sessionId) => props.rows.onItemMounted(sessionId, item))}
    />
  );
}

function BoardItem(props: { view: SessionRowView | RemoteRowView; rows: BoardRowEvents }): JSX.Element {
  const remoteView = () => (props.view.variant === 'remote' ? props.view : undefined);
  return (
    <Show when={remoteView()} fallback={<BoardRow view={props.view as SessionRowView} rows={props.rows} />}>
      {(view) => (
        <RemoteSessionRow
          view={view()}
          itemTag="li"
          onPress={() => props.rows.onPressRemote(view().key)}
          onRemove={() => props.rows.onRemoveRemote(view().key)}
          rowRef={(row) => props.rows.onRowMounted(view().key, row)}
          itemRef={(item) => props.rows.onItemMounted(view().key, item)}
        />
      )}
    </Show>
  );
}

function BoardScreen(props: BoardScreenProps & { slots: Partial<BoardScreenSlots> }): JSX.Element {
  const groups = () => props.state.read().groups;
  const hasGroups = () => groups().length > 0 || props.readMachines() !== null;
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
                  {(view) => <BoardItem view={view()} rows={props.rows} />}
                </For>
                <For each={group().boards} keyed={(view) => view.key}>
                  {(view) => <BoardRow view={view()} rows={props.rows} />}
                </For>
              </ul>
              <Show when={group().archivedBoards.length > 0}>
                <Disclosure class="phone-board-archive" summary="Archived">
                  <ul class="phone-board-group-rows" aria-label={`${group().header.label} archived boards`}>
                    <For each={group().archivedBoards} keyed={(view) => view.key}>
                      {(view) => <BoardRow view={view()} rows={props.rows} />}
                    </For>
                  </ul>
                </Disclosure>
              </Show>
            </section>
          )}
        </For>
        <Show when={props.readMachines()}>{(group) => <MachinesGroup group={group()} listClass="phone-board-group-rows" />}</Show>
      </div>
      <div ref={(element) => { props.slots.empty = element; }} class="phone-empty" hidden={hasGroups()}>
        <div hidden={isFirstRun()}><EmptyState variant="centered" title="No sessions" text="Spawn a session to start watching." /></div>
      </div>
      <AddSessionRow />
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
