import { createMemo, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ActionMenu } from '../../ui/ActionMenu.tsx';

interface BoardMenuProps {
  hasLink: () => boolean;
  isPhoneLayout: () => boolean;
  onPresent: () => void;
  onRename: () => void;
  onLinkFolder: () => void;
  onUnlinkFolder: () => void;
  onBoardSettings: () => void;
  onDeleteBoard: () => void;
  onMenuRootRef: (element: HTMLDivElement) => void;
}

export function BoardMenu(props: BoardMenuProps): JSX.Element {
  const [isOpen, setOpen] = createSignal(false);
  const [openSnapshot, setOpenSnapshot] = createSignal({ showSettings: true, showUnlink: false });

  const handleOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) {
      setOpenSnapshot({
        showSettings: !props.isPhoneLayout(),
        showUnlink: props.hasLink(),
      });
    }
    setOpen(nextOpen);
  };

  const items = createMemo(() => {
    const snapshot = openSnapshot();
    return [
      { label: 'Present', action: 'present-board', onSelect: props.onPresent },
      { label: 'Rename board', action: 'rename-board', onSelect: props.onRename },
      { label: 'Link to folder', action: 'link-board-folder', onSelect: props.onLinkFolder },
      ...(snapshot.showUnlink ? [{ label: 'Unlink folder', action: 'unlink-board-folder', onSelect: props.onUnlinkFolder }] : []),
      ...(snapshot.showSettings ? [{ label: 'Board settings', action: 'board-settings', onSelect: props.onBoardSettings }] : []),
      { label: 'Delete board', action: 'delete-board', tone: 'danger' as const, onSelect: props.onDeleteBoard },
    ];
  });

  return (
    <div ref={props.onMenuRootRef} class="session-overflow wb-board-menu">
      <ActionMenu
        label="Board actions"
        menuLabel="Board menu"
        action="open-board-menu"
        menuClass="popup-menu session-overflow-menu"
        itemClass="popup-menu-item visible"
        items={items()}
        open={isOpen()}
        onOpenChange={handleOpenChange}
      />
    </div>
  );
}
