import { For, Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { RailItem, FocusRailGroup, RosterGroupHeaderModel } from './focus-rail-core.ts';
import { UNSPLIT_SLOT_ITEM } from './focus-rail-core.ts';
import { AddSessionRow } from './AddSessionRow.tsx';
import { openSpeakerAhead } from '../interface-sound/interface-sound.ts';
import { MachinesGroup } from '../machines/MachinesGroup.tsx';
import { RemoteSessionRow } from '../machines/RemoteSessionRow.tsx';
import type { MachinesGroupModel, RemoteRowView } from '../machines/machines-core.ts';
import { mountIsland } from '../ui/island.ts';
import { PaneToggleButton } from '../ui/PaneToggleButton.tsx';
import { RosterGroupHeader } from './RosterGroupHeader.tsx';
import { SessionRow } from '../SessionRow.tsx';
import type { SessionRowView } from '../SessionRow.tsx';

interface FocusRailEvents {
  onAdd: (group: RosterGroupHeaderModel) => void;
  onToggleCollapsed: () => void;
  onMouseDown: (event: MouseEvent) => void;
  onPointerOver: (event: PointerEvent) => void;
  onPointerOut: (event: PointerEvent) => void;
  onDragStart: (event: DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
  onRailClick: (event: MouseEvent) => void;
  onRailKeyDown: (event: KeyboardEvent) => void;
  onRailDragOver: (event: DragEvent) => void;
  onRailDrop: (event: DragEvent) => void;
}

interface FocusRailRowEvents {
  onPress: (view: SessionRowView, event: MouseEvent) => void;
  onRemove: (view: SessionRowView) => void;
  onRemoveRemote: (rowId: string) => void;
  onUndoRemove: (view: SessionRowView) => void;
  onRowMounted: (sessionId: string, row: HTMLButtonElement) => void;
  onItemMounted: (sessionId: string, item: HTMLElement) => void;
  onPressRemote: (rowId: string) => void;
}

export interface RailParts {
  brand: HTMLElement;
  viewKeys: HTMLElement;
  gestures: HTMLElement;
  tools: HTMLElement;
}

export type RailRowView = SessionRowView | RemoteRowView;

interface FocusRailProps {
  parts: RailParts;
  head: HTMLElement;
  keyShortcuts: string;
  isFoldMotion: boolean;
  railRef: (rail: HTMLElement) => void;
  groups: readonly FocusRailGroup<RailRowView>[];
  machines: MachinesGroupModel | null;
  isUnsplitOver: boolean;
  tabStopSessionId: string | null;
  isCollapsed: boolean;
  events: FocusRailEvents;
  rows: FocusRailRowEvents;
}

function remoteViewOf(item: RailItem<RailRowView>): RemoteRowView | undefined {
  return typeof item !== 'string' && item.variant === 'remote' ? item : undefined;
}

function railItemKeyOf(item: RailItem<RailRowView>): string {
  return typeof item === 'string' ? item : item.key;
}

function sessionIdOfView(view: SessionRowView): string | null {
  return view.variant === 'session' ? view.source.sessionId : null;
}

function mountedSessionIdOf(view: SessionRowView, recordMounted: (sessionId: string) => void): void {
  const sessionId = sessionIdOfView(view);
  if (sessionId !== null) recordMounted(sessionId);
}

function SessionList(props: { group: FocusRailGroup<RailRowView>; events: FocusRailProps['events']; children: JSX.Element }): JSX.Element {
  return (
    <div
      class="focus-rail-list"
      role="listbox"
      aria-label={`${props.group.label} sessions`}
      data-folded={String(props.group.isFolded)}
      onMouseDown={(event) => props.events.onMouseDown(event)}
      onPointerOver={(event) => props.events.onPointerOver(event)}
      onPointerOut={(event) => props.events.onPointerOut(event)}
      onDragStart={(event) => props.events.onDragStart(event)}
      onDragEnd={() => props.events.onDragEnd()}
      onDragOver={(event) => props.events.onDragOver(event)}
      onDragLeave={(event) => props.events.onDragLeave(event)}
      onDrop={(event) => props.events.onDrop(event)}
    >
      {props.children}
    </div>
  );
}

function RailRemoteRow(props: { view: RemoteRowView } & Pick<FocusRailProps, 'tabStopSessionId' | 'rows'>): JSX.Element {
  return (
    <RemoteSessionRow
      view={props.view}
      itemTag="div"
      isTabStop={props.view.key === props.tabStopSessionId}
      onPress={() => props.rows.onPressRemote(props.view.key)}
      onRemove={() => props.rows.onRemoveRemote(props.view.key)}
      rowRef={(row) => props.rows.onRowMounted(props.view.key, row)}
      itemRef={(item) => props.rows.onItemMounted(props.view.key, item)}
    />
  );
}

function FocusRail(props: FocusRailProps): JSX.Element {
  const railRow = (view: () => SessionRowView): JSX.Element => (
    <SessionRow
      view={view()}
      isTabStop={props.tabStopSessionId !== null && sessionIdOfView(view()) === props.tabStopSessionId}
      onPress={(event) => props.rows.onPress(view(), event)}
      onRemove={() => props.rows.onRemove(view())}
      onUndoRemove={() => props.rows.onUndoRemove(view())}
      rowRef={(row) => mountedSessionIdOf(view(), (sessionId) => props.rows.onRowMounted(sessionId, row))}
      itemRef={(item) => mountedSessionIdOf(view(), (sessionId) => props.rows.onItemMounted(sessionId, item))}
    />
  );
  const itemContent = (item: () => RailItem<RailRowView>): JSX.Element => (
    <Switch fallback={railRow(item as () => SessionRowView)}>
      <Match when={item() === UNSPLIT_SLOT_ITEM}>
        <div class="rail-unsplit-slot" data-over={props.isUnsplitOver ? '' : undefined}>Drop here to unsplit</div>
      </Match>
      <Match when={remoteViewOf(item())}>{(view) => <RailRemoteRow view={view()} tabStopSessionId={props.tabStopSessionId} rows={props.rows} />}</Match>
    </Switch>
  );
  return (
    <div class="rail" onPointerEnter={openSpeakerAhead}>
      <div class="rail-header">
        {props.parts.brand}
        <PaneToggleButton label="Session rail" action="toggle-rail" paneSide="left" isCollapsed={props.isCollapsed} class="rail-toggle" onClick={() => props.events.onToggleCollapsed()} />
      </div>
      {props.parts.viewKeys}
      <nav
        class="focus-rail"
        id="focus-rail"
        aria-label="Session roster"
        aria-keyshortcuts={props.keyShortcuts}
        data-fold-motion={props.isFoldMotion ? 'true' : undefined}
        ref={(rail) => props.railRef(rail)}
        onClick={(event) => props.events.onRailClick(event)}
        onKeyDown={(event) => props.events.onRailKeyDown(event)}
        onDragOver={(event) => props.events.onRailDragOver(event)}
        onDrop={(event) => props.events.onRailDrop(event)}
      >
        {props.head}
        <For each={props.groups} keyed={(group) => group.key}>
          {(group) => (
            <>
              <RosterGroupHeader group={group()} onAdd={props.events.onAdd} canFold />
              <SessionList group={group()} events={props.events}>
                <For each={group().items} keyed={railItemKeyOf}>{(item) => itemContent(item)}</For>
              </SessionList>
            </>
          )}
        </For>
        <Show when={props.machines}>{(group) => <MachinesGroup group={group()} listClass="focus-rail-list" canFold />}</Show>
      </nav>
      {props.parts.gestures}
      <div class="rail-foot">
        <AddSessionRow />
        {props.parts.tools}
      </div>
    </div>
  );
}

export function mountFocusRail(host: HTMLElement, props: Omit<FocusRailProps, 'groups' | 'machines' | 'isUnsplitOver' | 'tabStopSessionId' | 'isFoldMotion' | 'isCollapsed'>, readGroups: () => FocusRailProps['groups'], readMachines: () => MachinesGroupModel | null, isUnsplitOver: () => boolean, readTabStop: () => string | null, isFoldMotion: () => boolean, isCollapsed: () => boolean): void {
  mountIsland(host, () => <FocusRail {...props} groups={readGroups()} machines={readMachines()} isUnsplitOver={isUnsplitOver()} tabStopSessionId={readTabStop()} isFoldMotion={isFoldMotion()} isCollapsed={isCollapsed()} />);
}
