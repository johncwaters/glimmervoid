import type { JSX } from '@solidjs/web';
import { ActionMenu } from '../ui/ActionMenu.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

interface SettingsAccountMenuProps {
  accountId: string;
  label: string;
  onRename: () => void;
  onSignInAgain: () => void;
  onRemove: () => void;
}

const openMenuAccountId = createSyncedSignal<string | null>(null);

export function closeSettingsAccountMenu(): void {
  openMenuAccountId.update(null);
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
          { label: 'Sign in again', action: 'sign-in-account-again', onSelect: () => props.onSignInAgain() },
          { label: 'Remove', action: 'remove-account', tone: 'danger', onSelect: () => props.onRemove() },
        ]}
        open={openMenuAccountId.read() === props.accountId}
        onOpenChange={(isOpen) => {
          openMenuAccountId.update((openAccountId) => {
            if (isOpen) return props.accountId;
            return openAccountId === props.accountId ? null : openAccountId;
          });
        }}
      />
    </div>
  );
}
