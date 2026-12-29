import { For, Show, createMemo, createUniqueId, onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MORE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { buttonDescriptor } from './button-core.ts';
import { Pressable } from './Pressable.tsx';
import { focusedMenuItemIndex, holdPagePointerEvents, shownMenuItems } from './modal-state.ts';
import {
  EMPTY_MENU_TYPEAHEAD,
  advanceMenuTypeahead,
  findTypeaheadIndex,
  hasShortcutModifier,
  menuItemDescriptor,
  menuKeyIntent,
  nextMenuItemIndex,
  openingRowForTriggerKey,
  placeMenu,
  restoredMenuRowIndex,
} from './popup-menu-core.ts';
import type { MenuItemTone, MenuKeyIntent, MenuOpeningRow } from './popup-menu-core.ts';

interface ActionMenuItem {
  key?: string;
  label: string;
  detail?: string;
  disabled?: boolean;
  action: string;
  tone?: MenuItemTone;
  checked?: boolean;
  isRadio?: boolean;
  opensDialog?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

interface ActionMenuProps {
  label: string;
  menuLabel?: string;
  action: string;
  triggerVariant?: 'icon' | 'outline-icon';
  icon?: JSX.Element;
  hidden?: boolean;
  menuClass: string;
  itemClass: string;
  itemTextClass?: string;
  items: readonly ActionMenuItem[];
  open: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

interface OpenMenuSurfaceProps {
  wire: (menu: HTMLDivElement) => () => void;
  id: string;
  labelledBy: string;
  menuLabel?: string;
  class: string;
  children: JSX.Element;
  onKeyDown: (event: KeyboardEvent) => void;
  onFocusIn: () => void;
  onFocusOut: (event: FocusEvent) => void;
  onToggle: (event: Event) => void;
}

function OpenMenuSurface(props: OpenMenuSurfaceProps): JSX.Element {
  let unwireMenu = (): void => undefined;
  onCleanup(() => unwireMenu());
  return (
    <div
      ref={(menu: HTMLDivElement) => { unwireMenu = props.wire(menu); }}
      id={props.id}
      role="menu"
      tabindex={-1}
      popover="auto"
      aria-label={props.menuLabel}
      aria-labelledby={props.menuLabel ? undefined : props.labelledBy}
      data-expanded=""
      class={props.class}
      onKeyDown={props.onKeyDown}
      onFocusIn={props.onFocusIn}
      onFocusOut={props.onFocusOut}
      onToggle={props.onToggle}
    >
      {props.children}
    </div>
  );
}

function checkableRoleOf(item: ActionMenuItem): 'menuitem' | 'menuitemcheckbox' | 'menuitemradio' {
  if (item.checked === undefined) return 'menuitem';
  return item.isRadio ? 'menuitemradio' : 'menuitemcheckbox';
}

function isFocusLostInMenu(menu: HTMLElement): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body) return true;
  return active instanceof Element && menu.contains(active) && active.matches(':disabled');
}

function ActionMenuRow(props: { item: ActionMenuItem; itemClass: string; itemTextClass?: string; onChoose: (item: ActionMenuItem) => void }): JSX.Element {
  const row = createMemo(() => menuItemDescriptor({
    label: props.item.label,
    className: props.itemClass,
    tone: props.item.tone,
    role: checkableRoleOf(props.item),
    checked: props.item.checked,
  }));
  return (
    <>
      <Show when={props.item.separatorBefore}><hr class="menu-divider" /></Show>
      <Pressable
        class={row().className}
        tabindex={-1}
        role={row().role}
        aria-checked={row().ariaChecked}
        aria-haspopup={props.item.opensDialog ? 'dialog' : undefined}
        data-action={props.item.action}
        data-tone={row().tone ?? undefined}
        disabled={props.item.disabled}
        onClick={() => props.onChoose(props.item)}
      >
        <span class={props.itemTextClass}>{row().label}</span>
        <Show when={props.item.detail}>{(detail) => <span class="popup-menu-item-detail">{detail()}</span>}</Show>
      </Pressable>
    </>
  );
}

export function ActionMenu(props: ActionMenuProps): JSX.Element {
  const trigger = createMemo(() => buttonDescriptor({ variant: props.triggerVariant ?? 'icon', size: 'small', label: props.label, action: props.action, hidden: props.hidden }));
  const triggerId = createUniqueId();
  const menuId = createUniqueId();
  let triggerElement: HTMLButtonElement | undefined;
  let menuElement: HTMLDivElement | undefined;
  let openingRow: MenuOpeningRow = 'first';

  const closeAndReturnFocus = (): void => {
    props.onOpenChange(false);
    triggerElement?.focus({ preventScroll: true });
  };

  const focusOpeningRow = (menu: HTMLElement | undefined): void => {
    if (!menu) return;
    const rows = shownMenuItems(menu);
    const openingRowElement = openingRow === 'last' ? rows.at(-1) : rows[0];
    openingRow = 'first';
    (openingRowElement ?? menu).focus({ preventScroll: true });
  };

  const chooseItem = (item: ActionMenuItem): void => {
    closeAndReturnFocus();
    queueMicrotask(item.onSelect);
  };

  const handleTriggerKeydown = (event: KeyboardEvent): void => {
    const rowToOpenOn = openingRowForTriggerKey(event.key, hasShortcutModifier(event));
    if (rowToOpenOn === null) return;
    event.preventDefault();
    openingRow = rowToOpenOn;
    if (!props.open) {
      props.onOpenChange(true);
      return;
    }
    focusOpeningRow(menuElement);
  };

  const handleTriggerClick = (): void => {
    openingRow = 'first';
    props.onOpenChange(!props.open);
  };

  let typeahead = EMPTY_MENU_TYPEAHEAD;
  let lastFocusedRowIndex = -1;

  const place = (): void => {
    if (!triggerElement || !menuElement?.isConnected) return;
    const anchor = triggerElement.getBoundingClientRect();
    const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
    const position = placeMenu(anchor, { width: menuElement.offsetWidth, height: menuElement.offsetHeight }, viewport);
    menuElement.style.position = 'fixed';
    menuElement.style.margin = '0';
    menuElement.style.inset = `${position.top}px auto auto ${position.left}px`;
  };

  const moveFocus = (menu: HTMLElement, event: KeyboardEvent): void => {
    const rows = shownMenuItems(menu);
    const nextIndex = nextMenuItemIndex(event.key, focusedMenuItemIndex(rows), rows.length);
    if (nextIndex === null) return;
    event.preventDefault();
    typeahead = EMPTY_MENU_TYPEAHEAD;
    rows[nextIndex].focus();
  };

  const jumpByTypeahead = (menu: HTMLElement, event: KeyboardEvent): void => {
    const rows = shownMenuItems(menu);
    typeahead = advanceMenuTypeahead(typeahead, event.key, event.timeStamp);
    const matchedIndex = findTypeaheadIndex(rows.map((row) => row.firstElementChild?.textContent ?? row.textContent ?? ''), typeahead.query, focusedMenuItemIndex(rows));
    if (matchedIndex === null) return;
    event.preventDefault();
    rows[matchedIndex].focus();
  };

  const menuKeyHandlers: Record<MenuKeyIntent, (menu: HTMLElement, event: KeyboardEvent) => void> = {
    close: (_menu, event) => {
      event.preventDefault();
      event.stopPropagation();
      closeAndReturnFocus();
    },
    leave: () => {
      triggerElement?.focus({ preventScroll: true });
      props.onOpenChange(false);
    },
    swallow: (_menu, event) => event.preventDefault(),
    move: moveFocus,
    typeahead: jumpByTypeahead,
  };

  const handleMenuKeydown = (event: KeyboardEvent): void => {
    const intent = menuKeyIntent(event.key, hasShortcutModifier(event));
    if (!menuElement || intent === null) return;
    menuKeyHandlers[intent](menuElement, event);
  };

  const handleMenuFocusOut = (event: FocusEvent): void => {
    const nextFocused = event.relatedTarget;
    if (!(nextFocused instanceof Node)) return;
    if (menuElement?.contains(nextFocused) || triggerElement?.contains(nextFocused)) return;
    props.onOpenChange(false);
  };

  const rememberFocusedRow = (): void => {
    if (!menuElement) return;
    lastFocusedRowIndex = focusedMenuItemIndex(shownMenuItems(menuElement));
  };

  const handleMenuToggle = (event: Event): void => {
    if (!(event instanceof ToggleEvent) || event.newState !== 'closed' || !props.open) return;
    props.onOpenChange(false);
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    triggerElement?.focus({ preventScroll: true });
  };

  const returnLostFocus = (): void => {
    if (!menuElement || !isFocusLostInMenu(menuElement)) return;
    const rows = shownMenuItems(menuElement);
    const restoredIndex = restoredMenuRowIndex(lastFocusedRowIndex, rows.length);
    (restoredIndex !== null ? rows[restoredIndex] : menuElement).focus({ preventScroll: true });
  };

  const wireOpenMenu = (menu: HTMLDivElement): (() => void) => {
    menuElement = menu;
    typeahead = EMPTY_MENU_TYPEAHEAD;
    lastFocusedRowIndex = -1;
    let releasePagePointerEvents = (): void => undefined;
    const sizeWatcher = new ResizeObserver(place);
    const rowWatcher = new MutationObserver(returnLostFocus);

    queueMicrotask(() => {
      if (!menu.isConnected) return;
      releasePagePointerEvents = holdPagePointerEvents();
      menu.showPopover();
      place();
      sizeWatcher.observe(menu);
      sizeWatcher.observe(document.documentElement);
      rowWatcher.observe(menu, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
      focusOpeningRow(menu);
    });

    return () => {
      sizeWatcher.disconnect();
      rowWatcher.disconnect();
      releasePagePointerEvents();
      if (menuElement === menu) menuElement = undefined;
    };
  };

  return (
    <>
      <Pressable
        ref={(element: HTMLButtonElement) => { triggerElement = element; }}
        id={triggerId}
        class={`${trigger().className} action-menu-trigger`}
        data-variant={trigger().variant}
        data-size={trigger().size}
        data-action={trigger().action}
        aria-label={trigger().ariaLabel}
        aria-haspopup="menu"
        aria-expanded={props.open ? 'true' : 'false'}
        aria-controls={props.open ? menuId : undefined}
        hidden={trigger().hidden}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeydown}
      >
        {props.icon ?? createLineIcon(MORE_ICON_PATH)}
      </Pressable>
      <Show when={props.open}>
        <OpenMenuSurface
          wire={wireOpenMenu}
          id={menuId}
          labelledBy={triggerId}
          menuLabel={props.menuLabel}
          class={`${props.menuClass} action-menu`}
          onKeyDown={handleMenuKeydown}
          onFocusIn={rememberFocusedRow}
          onFocusOut={handleMenuFocusOut}
          onToggle={handleMenuToggle}
        >
          <For each={props.items} keyed={(item) => item.key ?? item.action}>
            {(item) => <ActionMenuRow item={item()} itemClass={props.itemClass} itemTextClass={props.itemTextClass} onChoose={chooseItem} />}
          </For>
        </OpenMenuSurface>
      </Show>
    </>
  );
}
