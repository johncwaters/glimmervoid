import { createMemo, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ActionMenu } from '../ui/ActionMenu.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { SessionMenuAction, SessionMenuEntry } from './session-menu-core.ts';

interface SessionMenuOptions {
  readEntries: () => SessionMenuEntry[];
  run: (action: SessionMenuAction) => void;
}

interface SessionMenuProps {
  entries: readonly SessionMenuEntry[];
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  run: (action: SessionMenuAction) => void;
}

export interface SessionMenuHandle {
  host: HTMLElement;
  refresh: () => void;
  close: () => void;
  unmount: () => void;
}

function SessionMenu(props: SessionMenuProps): JSX.Element {
  const items = createMemo(() => props.entries.map((entry) => ({ ...entry, onSelect: () => props.run(entry.action) })));
  return (
    <ActionMenu
      label="Session actions"
      action="session-menu"
      menuClass="popup-menu session-menu"
      itemClass="popup-menu-item"
      items={items()}
      open={props.isOpen}
      onOpenChange={props.onOpenChange}
    />
  );
}

export function mountSessionMenu(host: HTMLElement, options: SessionMenuOptions): SessionMenuHandle {
  const entries = createSyncedSignal<readonly SessionMenuEntry[]>([]);
  const isOpen = createSyncedSignal(false);
  const refresh = (): void => { entries.update(options.readEntries()); };
  const setOpen = (shouldOpen: boolean): void => {
    if (shouldOpen) refresh();
    isOpen.update(shouldOpen);
  };
  const close = (): void => {
    if (!isOpen.peek()) return;
    isOpen.update(false);
    flush();
  };
  const unmount = mountIsland(host, () => (
    <SessionMenu entries={entries.read()} isOpen={isOpen.read()} onOpenChange={setOpen} run={options.run} />
  ), { lifecycleHost: document.body });
  return { host, refresh, close, unmount };
}
