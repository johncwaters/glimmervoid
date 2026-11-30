import { DropdownMenu } from '@kobalte/core/dropdown-menu';
import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MENU_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { buttonDescriptor } from './button-core.ts';
import { menuItemDescriptor } from './popup-menu-core.ts';
import type { MenuItemTone } from './popup-menu-core.ts';

interface ActionMenuItem {
  label: string;
  action: string;
  tone?: MenuItemTone;
  checked?: boolean;
  opensDialog?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

interface ActionMenuProps {
  label: string;
  action: string;
  hidden?: boolean;
  menuClass: string;
  itemClass: string;
  itemTextClass?: string;
  items: readonly ActionMenuItem[];
  open: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

export function ActionMenu(props: ActionMenuProps): JSX.Element {
  const trigger = createMemo(() => buttonDescriptor({ variant: 'icon', size: 'small', label: props.label, action: props.action, hidden: props.hidden }));
  let chosenItem: ActionMenuItem | null = null;
  const runChosenItem = (): void => {
    const item = chosenItem;
    chosenItem = null;
    item?.onSelect();
  };
  return (
    <DropdownMenu open={props.open} onOpenChange={(isOpen) => { if (isOpen) chosenItem = null; props.onOpenChange(isOpen); }} preventScroll={false} placement="bottom-end" gutter={2} shift={-4}>
      <DropdownMenu.Trigger class={`${trigger().className} action-menu-trigger`} data-variant={trigger().variant} data-size={trigger().size} data-action={trigger().action} aria-label={trigger().ariaLabel} hidden={trigger().hidden}>
        {createLineIcon(MENU_ICON_PATH, '1.5')}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content class={props.menuClass} onCloseAutoFocus={() => { if (!props.open) queueMicrotask(runChosenItem); }}>
        <For each={props.items} keyed={(item) => item.action}>
          {(item) => {
            const row = createMemo(() => menuItemDescriptor({ label: item().label, role: item().checked === undefined ? 'menuitem' : 'menuitemcheckbox', checked: item().checked }));
            return (
              <>
                <Show when={item().separatorBefore}><DropdownMenu.Separator as="div" class="menu-divider" /></Show>
                <DropdownMenu.Item
                  as="button"
                  textValue={item().label}
                  class={props.itemClass}
                  role={row().role}
                  aria-checked={row().ariaChecked}
                  aria-haspopup={item().opensDialog ? 'dialog' : undefined}
                  data-action={item().action}
                  data-tone={item().tone}
                  onSelect={() => { chosenItem = item(); }}
                >
                  <span class={props.itemTextClass}>{item().label}</span>
                </DropdownMenu.Item>
              </>
            );
          }}
        </For>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
