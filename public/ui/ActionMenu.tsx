import { DropdownMenu } from '@kobalte/core/dropdown-menu';
import { For, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MENU_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { buttonDescriptor } from './button-core.ts';

interface ActionMenuItem {
  label: string;
  action: string;
  onSelect: () => void;
}

interface ActionMenuProps {
  label: string;
  action: string;
  hidden?: boolean;
  menuClass: string;
  itemClass: string;
  itemTextClass: string;
  items: readonly ActionMenuItem[];
  open: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

export function ActionMenu(props: ActionMenuProps): JSX.Element {
  const trigger = createMemo(() => buttonDescriptor({ variant: 'icon', size: 'small', label: props.label, action: props.action, hidden: props.hidden }));
  return (
    <DropdownMenu open={props.open} onOpenChange={(isOpen) => props.onOpenChange(isOpen)} preventScroll={false} placement="bottom-end" gutter={2} shift={-4}>
      <DropdownMenu.Trigger class={trigger().className} data-variant={trigger().variant} data-size={trigger().size} data-action={trigger().action} aria-label={trigger().ariaLabel} hidden={trigger().hidden}>
        {createLineIcon(MENU_ICON_PATH, '1.5')}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content class={props.menuClass}>
        <For each={props.items}>
          {(item) => (
            <DropdownMenu.Item as="button" class={props.itemClass} data-action={item.action} onSelect={() => item.onSelect()}>
              <span class={props.itemTextClass}>{item.label}</span>
            </DropdownMenu.Item>
          )}
        </For>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
