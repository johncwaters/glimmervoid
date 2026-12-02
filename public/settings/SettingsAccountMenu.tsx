import type { JSX } from '@solidjs/web';
import { ActionMenu } from '../ui/ActionMenu.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

interface SettingsAccountMenuProps {
  menuKey: string;
  label: string;
  onRename: () => void;
  onSignInAgain?: () => void;
  onRemove?: () => void;
}

const openMenuKey = createSyncedSignal<string | null>(null);

export function closeSettingsAccountMenu(): void {
  openMenuKey.update(null);
}

export function SettingsAccountMenu(props: SettingsAccountMenuProps): JSX.Element {
  return (
    <div class="settings-accounts-menu">
      <ActionMenu
        label={props.label}
        action="agent-account-menu"
        menuClass="popup-menu settings-accounts-menu-panel"
        itemClass="popup-menu-item settings-accounts-menu-item"
        items={[
          { label: 'Rename', action: 'rename-account', onSelect: () => props.onRename() },
          ...(props.onSignInAgain ? [{ label: 'Sign in again', action: 'sign-in-account-again', onSelect: () => props.onSignInAgain?.() }] : []),
          ...(props.onRemove ? [{ label: 'Remove', action: 'remove-account', tone: 'danger' as const, onSelect: () => props.onRemove?.() }] : []),
        ]}
        open={openMenuKey.read() === props.menuKey}
        onOpenChange={(isOpen) => {
          openMenuKey.update((currentKey) => {
            if (isOpen) return props.menuKey;
            return currentKey === props.menuKey ? null : currentKey;
          });
        }}
      />
    </div>
  );
}
