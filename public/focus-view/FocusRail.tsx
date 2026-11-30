import { For, Match, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { RailItem, FocusRailGroup } from './focus-rail-core.ts';
import { ARCHIVED_BOARDS_ITEM, UNSPLIT_SLOT_ITEM } from './focus-rail-core.ts';
import { mountIsland } from '../ui/island.ts';
import { RosterGroupHeader } from './RosterGroupHeader.tsx';

export interface FocusRailEvents {
  onAdd: (path: string | undefined, label: string | undefined) => void;
  onStatusKeyToggle: (isOpen: boolean) => void;
  onMouseDown: (event: MouseEvent) => void;
  onPointerOver: (event: PointerEvent) => void;
  onPointerOut: (event: PointerEvent) => void;
  onDragStart: (event: DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

interface FocusRailProps {
  head: HTMLElement;
  ledger: HTMLElement;
  statusLegend: HTMLElement;
  isStatusKeyInitiallyOpen: boolean;
  groups: readonly FocusRailGroup<HTMLElement>[];
  isUnsplitOver: boolean;
  events: FocusRailEvents;
}

export function FocusRail(props: FocusRailProps): JSX.Element {
  const itemContent = (item: RailItem<HTMLElement>, group: () => FocusRailGroup<HTMLElement>): JSX.Element => (
    <Switch fallback={item as JSX.Element}>
      <Match when={item === UNSPLIT_SLOT_ITEM}>
        <div class="rail-unsplit-slot" data-over={props.isUnsplitOver ? '' : undefined}>Drop here to unsplit</div>
      </Match>
      <Match when={item === ARCHIVED_BOARDS_ITEM}>
        <details class="focus-board-archive" data-board-node={`archive:${group().key}`}>
          <summary class="focus-board-archive-summary">Archived</summary>
          <div class="focus-board-archive-list">
            <For each={group().archivedNodes}>{(node) => node}</For>
          </div>
        </details>
      </Match>
    </Switch>
  );
  return (
    <>
      {props.head}
      {props.ledger}
      <details class="rail-section rail-status-key" open={props.isStatusKeyInitiallyOpen} onToggle={(event) => props.events.onStatusKeyToggle(event.currentTarget.open)}>
        <summary class="rail-section-summary">Status key</summary>
        {props.statusLegend}
      </details>
      <For each={props.groups} keyed={(group) => group.key}>
        {(group) => (
          <>
            <RosterGroupHeader group={group()} onAdd={props.events.onAdd} canFold />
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
              <For each={group().items}>{(item) => itemContent(item, group)}</For>
            </div>
          </>
        )}
      </For>
    </>
  );
}

export function mountFocusRail(host: HTMLElement, props: Omit<FocusRailProps, 'groups' | 'isUnsplitOver'>, readGroups: () => FocusRailProps['groups'], isUnsplitOver: () => boolean): void {
  mountIsland(host, () => <FocusRail {...props} groups={readGroups()} isUnsplitOver={isUnsplitOver()} />);
}
