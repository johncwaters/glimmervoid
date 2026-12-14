import { For, Match, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { RailItem, FocusRailGroup, RosterGroupHeaderModel } from './focus-rail-core.ts';
import { UNSPLIT_SLOT_ITEM } from './focus-rail-core.ts';
import { AddSessionRow } from './AddSessionRow.tsx';
import { openSpeakerAhead } from '../interface-sound/interface-sound.ts';
import { mountIsland } from '../ui/island.ts';
import { PaneToggleButton } from '../ui/PaneToggleButton.tsx';
import { RosterGroupHeader } from './RosterGroupHeader.tsx';
import { SessionRow } from '../SessionRow.tsx';
import type { SessionRowView } from '../SessionRow.tsx';

interface FocusRailEvents {
  onAdd: (path: string | undefined, label: string | undefined) => void;
  onToggleBoard: (group: RosterGroupHeaderModel) => void;
  onStatusKeyToggle: (isOpen: boolean) => void;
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
  onUndoRemove: (view: SessionRowView) => void;
  onRowMounted: (sessionId: string, row: HTMLButtonElement) => void;
  onItemMounted: (sessionId: string, item: HTMLElement) => void;
}

export interface RailParts {
  brand: HTMLElement;
  viewKeys: HTMLElement;
  tools: HTMLElement;
}

interface FocusRailProps {
  parts: RailParts;
  head: HTMLElement;
  statusLegend: HTMLElement;
  isStatusKeyInitiallyOpen: boolean;
  keyShortcuts: string;
  isFoldMotion: boolean;
  railRef: (rail: HTMLElement) => void;
  groups: readonly FocusRailGroup<SessionRowView>[];
  isUnsplitOver: boolean;
  tabStopSessionId: string | null;
  isCollapsed: boolean;
  events: FocusRailEvents;
  rows: FocusRailRowEvents;
}

function railItemKeyOf(item: RailItem<SessionRowView>): string {
  return typeof item === 'string' ? item : item.key;
}

function sessionIdOfView(view: SessionRowView): string | null {
  return view.variant === 'session' ? view.source.sessionId : null;
}

function mountedSessionIdOf(view: SessionRowView, recordMounted: (sessionId: string) => void): void {
  const sessionId = sessionIdOfView(view);
  if (sessionId !== null) recordMounted(sessionId);
}

function doesNameRepeatGroup(view: SessionRowView, groupLabel: string): boolean {
  if (view.variant !== 'session') return false;
  const name = view.source.name;
  return name === groupLabel || (name.startsWith(`${groupLabel} `) && /^\(\d+\)$/.test(name.slice(groupLabel.length + 1)));
}

export function FocusRail(props: FocusRailProps): JSX.Element {
  const railRow = (view: () => SessionRowView, groupLabel: () => string): JSX.Element => (
    <SessionRow
      view={view()}
      isNameRepeatingGroup={doesNameRepeatGroup(view(), groupLabel())}
      isTabStop={props.tabStopSessionId !== null && sessionIdOfView(view()) === props.tabStopSessionId}
      onPress={(event) => props.rows.onPress(view(), event)}
      onRemove={() => props.rows.onRemove(view())}
      onUndoRemove={() => props.rows.onUndoRemove(view())}
      rowRef={(row) => mountedSessionIdOf(view(), (sessionId) => props.rows.onRowMounted(sessionId, row))}
      itemRef={(item) => mountedSessionIdOf(view(), (sessionId) => props.rows.onItemMounted(sessionId, item))}
    />
  );
  const itemContent = (item: () => RailItem<SessionRowView>, group: () => FocusRailGroup<SessionRowView>): JSX.Element => (
    <Switch fallback={railRow(item as () => SessionRowView, () => group().label)}>
      <Match when={item() === UNSPLIT_SLOT_ITEM}>
        <div class="rail-unsplit-slot" data-over={props.isUnsplitOver ? '' : undefined}>Drop here to unsplit</div>
      </Match>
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
              <RosterGroupHeader group={group()} onAdd={props.events.onAdd} onToggleBoard={props.events.onToggleBoard} canFold />
              <div
                class="focus-rail-list"
                role="listbox"
                aria-label={`${group().label} sessions`}
                data-folded={String(group().isFolded)}
                onMouseDown={(event) => props.events.onMouseDown(event)}
                onPointerOver={(event) => props.events.onPointerOver(event)}
                onPointerOut={(event) => props.events.onPointerOut(event)}
                onDragStart={(event) => props.events.onDragStart(event)}
                onDragEnd={() => props.events.onDragEnd()}
                onDragOver={(event) => props.events.onDragOver(event)}
                onDragLeave={(event) => props.events.onDragLeave(event)}
                onDrop={(event) => props.events.onDrop(event)}
              >
                <For each={group().items} keyed={railItemKeyOf}>{(item) => itemContent(item, group)}</For>
              </div>
            </>
          )}
        </For>
      </nav>
      <AddSessionRow />
      <div class="rail-foot">
        <details class="rail-status-key" open={props.isStatusKeyInitiallyOpen} onToggle={(event) => props.events.onStatusKeyToggle(event.currentTarget.open)}>
          <summary class="rail-section-summary">Status key</summary>
          {props.statusLegend}
        </details>
        {props.parts.tools}
      </div>
    </div>
  );
}

export function mountFocusRail(host: HTMLElement, props: Omit<FocusRailProps, 'groups' | 'isUnsplitOver' | 'tabStopSessionId' | 'isFoldMotion' | 'isCollapsed'>, readGroups: () => FocusRailProps['groups'], isUnsplitOver: () => boolean, readTabStop: () => string | null, isFoldMotion: () => boolean, isCollapsed: () => boolean): void {
  mountIsland(host, () => <FocusRail {...props} groups={readGroups()} isUnsplitOver={isUnsplitOver()} tabStopSessionId={readTabStop()} isFoldMotion={isFoldMotion()} isCollapsed={isCollapsed()} />);
}
