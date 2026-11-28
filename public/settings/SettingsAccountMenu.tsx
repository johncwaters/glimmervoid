import { onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MENU_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { buildMenuItem, popupMenu } from '../ui/popup-menu.ts';

interface SettingsAccountMenuProps {
  label: string;
  onRename: () => void;
  onSignInAgain: () => void;
  onRemove: () => void;
}

export function SettingsAccountMenu(props: SettingsAccountMenuProps): JSX.Element {
  let trigger: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
  onSettled(() => {
    if (!trigger || !menu) return;
    const listeners = new AbortController();
    const renameItem = buildMenuItem('Rename', 'settings-accounts-menu-item');
    renameItem.addEventListener('click', () => props.onRename(), { signal: listeners.signal });
    const signInItem = buildMenuItem('Sign in again', 'settings-accounts-menu-item');
    signInItem.addEventListener('click', () => props.onSignInAgain(), { signal: listeners.signal });
    const removeItem = buildMenuItem('Remove', 'settings-accounts-menu-item', { tone: 'danger' });
    removeItem.addEventListener('click', () => props.onRemove(), { signal: listeners.signal });
    menu.append(renameItem, signInItem, removeItem);
    popupMenu({ trigger, menu, signal: listeners.signal });
    return () => listeners.abort();
  });
  return (
    <div class="settings-accounts-menu">
      <Button variant="icon" size="small" label={props.label} icon={createLineIcon(MENU_ICON_PATH, '1.5')} action="agent-account-menu" ref={(element: HTMLButtonElement) => { trigger = element; }} />
      <div class="popup-menu settings-accounts-menu-panel" ref={(element) => { menu = element; }} />
    </div>
  );
}
