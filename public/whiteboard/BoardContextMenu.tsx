import { For, Show, createEffect, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { menuItemDescriptor } from '../ui/popup-menu-core.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  ariaKeyShortcutsOf,
  clampedMenuPosition,
  CLOSED_CONTEXT_MENU_STATE,
  contextMenuKeyOutcome,
  nonEmptyMenuGroups,
} from './board-context-menu-core.ts';
import type { BoardContextMenu, ContextMenuGroup, ContextMenuItem, ContextMenuState } from './board-context-menu-core.ts';

type SyncedMenuState = ReturnType<typeof createSyncedSignal<ContextMenuState>>;

interface BoardContextMenuViewProps {
  host: HTMLElement;
  state: SyncedMenuState;
  onClose: () => void;
  onFocusLeave: () => void;
  onEscape: () => void;
  onChoose: (item: ContextMenuItem) => void;
}

function menuItemsIn(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

function positionAndFocusMenu(menu: HTMLElement, host: HTMLElement, clientX: number, clientY: number): void {
  const { leftPx, topPx } = clampedMenuPosition(clientX, clientY, host.getBoundingClientRect(), menu.offsetWidth, menu.offsetHeight);
  menu.style.left = `${leftPx}px`;
  menu.style.top = `${topPx}px`;
  menuItemsIn(menu)[0]?.focus();
}

function BoardContextMenuView(props: BoardContextMenuViewProps): JSX.Element {
  let menuElement: HTMLDivElement | undefined;
  const current = () => props.state.read();
  const isOpen = () => current().status === 'open';

  createEffect(
    () => (isOpen() ? current().openSeq : 0),
    (openSeq) => {
      if (openSeq === 0 || !menuElement) return;
      const snapshot = props.state.peek();
      positionAndFocusMenu(menuElement, props.host, snapshot.clientX, snapshot.clientY);
    },
  );

  onSettled(() => {
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (event.target instanceof Node && menuElement?.contains(event.target)) return;
      props.onClose();
    };
    document.addEventListener('pointerdown', closeOnOutsidePress, { capture: true });
    return () => document.removeEventListener('pointerdown', closeOnOutsidePress, { capture: true });
  });

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!menuElement) return;
    const items = menuItemsIn(menuElement);
    const focusedIndex = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
    const outcome = contextMenuKeyOutcome(event.key, focusedIndex, items.length);
    if (outcome.kind === 'none') return;
    event.preventDefault();
    if (outcome.kind === 'close') {
      event.stopPropagation();
      props.onEscape();
      return;
    }
    items[outcome.index]?.focus();
  };

  const handleFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && menuElement?.contains(event.relatedTarget)) return;
    props.onFocusLeave();
  };

  return (
    <div
      ref={(element) => { menuElement = element; }}
      class="popup-menu wb-context-menu"
      role="menu"
      aria-label="Board actions"
      hidden={!isOpen()}
      onKeyDown={handleKeyDown}
      onFocusOut={handleFocusOut}
    >
      <For each={current().groups}>
        {(group, groupIndex) => (
          <>
            <Show when={groupIndex() > 0}>
              <hr class="wb-context-separator" />
            </Show>
            <For each={group}>
              {(item) => {
                const descriptor = menuItemDescriptor({ label: item.label, className: 'wb-context-item', tone: item.tone ?? 'neutral' });
                return (
                  <Pressable
                    class={descriptor.className}
                    role={descriptor.role}
                    data-tone={descriptor.tone ?? undefined}
                    aria-keyshortcuts={ariaKeyShortcutsOf(item.shortcut)}
                    onClick={() => props.onChoose(item)}
                  >
                    {descriptor.label}
                    <Show when={item.shortcut}>
                      {(shortcut) => (
                        <span class="wb-context-shortcut" aria-hidden="true">
                          {shortcut()}
                        </span>
                      )}
                    </Show>
                  </Pressable>
                );
              }}
            </For>
          </>
        )}
      </For>
    </div>
  );
}

export function createBoardContextMenu(host: HTMLElement, returnFocusTo: HTMLElement): BoardContextMenu {
  const state = createSyncedSignal<ContextMenuState>(CLOSED_CONTEXT_MENU_STATE);
  let openFlushDepth = 0;
  const isOpen = () => state.peek().status === 'open';
  const close = () => {
    if (!isOpen()) return;
    state.update((previous) => ({ ...CLOSED_CONTEXT_MENU_STATE, openSeq: previous.openSeq }));
    flush();
  };
  const closeOnFocusLeave = () => {
    if (openFlushDepth > 0) return;
    close();
  };
  const closeAndReturnFocus = () => {
    close();
    returnFocusTo.focus();
  };
  const choose = (item: ContextMenuItem) => {
    closeAndReturnFocus();
    item.run();
  };
  const openAt = (clientX: number, clientY: number, groups: readonly ContextMenuGroup[]) => {
    const filledGroups = nonEmptyMenuGroups(groups);
    if (filledGroups.length === 0) return;
    state.update((previous) => ({
      status: 'open',
      openSeq: previous.openSeq + 1,
      clientX,
      clientY,
      groups: filledGroups,
    }));
    openFlushDepth += 1;
    try {
      flush();
    } finally {
      openFlushDepth -= 1;
    }
  };
  mountIsland(
    host,
    () => (
      <BoardContextMenuView
        host={host}
        state={state}
        onClose={close}
        onFocusLeave={closeOnFocusLeave}
        onEscape={closeAndReturnFocus}
        onChoose={choose}
      />
    ),
    { lifecycleHost: document.body },
  );
  return { openAt, close, isOpen };
}

export type { BoardContextMenu, ContextMenuGroup };
