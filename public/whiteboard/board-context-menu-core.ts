import { nextRovingIndex } from '../roving-keys-core.ts';

export interface ContextMenuItem {
  label: string;
  shortcut: string | null;
  tone?: 'danger';
  run: () => void;
}

export type ContextMenuGroup = readonly ContextMenuItem[];

export interface BoardContextMenu {
  openAt(clientX: number, clientY: number, groups: readonly ContextMenuGroup[]): void;
  close(): void;
  isOpen(): boolean;
}

interface ContextMenuHostRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ContextMenuState {
  status: 'closed' | 'open';
  openSeq: number;
  clientX: number;
  clientY: number;
  groups: readonly ContextMenuGroup[];
}

export const CLOSED_CONTEXT_MENU_STATE: ContextMenuState = {
  status: 'closed',
  openSeq: 0,
  clientX: 0,
  clientY: 0,
  groups: [],
};

const MENU_EDGE_GAP_PX = 8;

export function nonEmptyMenuGroups(groups: readonly ContextMenuGroup[]): ContextMenuGroup[] {
  return groups.filter((group) => group.length > 0);
}

export function clampedMenuPosition(
  clientX: number,
  clientY: number,
  hostRect: ContextMenuHostRect,
  menuWidth: number,
  menuHeight: number,
): { leftPx: number; topPx: number } {
  const left = Math.min(clientX - hostRect.left, hostRect.width - menuWidth - MENU_EDGE_GAP_PX);
  const top = Math.min(clientY - hostRect.top, hostRect.height - menuHeight - MENU_EDGE_GAP_PX);
  return {
    leftPx: Math.max(MENU_EDGE_GAP_PX, left),
    topPx: Math.max(MENU_EDGE_GAP_PX, top),
  };
}

export function ariaKeyShortcutsOf(shortcut: string | null): string | undefined {
  return shortcut ? shortcut.replaceAll(' ', '') : undefined;
}

type ContextMenuKeyOutcome =
  | { kind: 'none' }
  | { kind: 'close' }
  | { kind: 'focus'; index: number };

export function contextMenuKeyOutcome(key: string, focusedIndex: number, itemCount: number): ContextMenuKeyOutcome {
  if (key === 'Escape') return { kind: 'close' };
  const nextIndex = nextRovingIndex(key, focusedIndex, itemCount, 'vertical');
  if (nextIndex === null) return { kind: 'none' };
  return { kind: 'focus', index: nextIndex };
}
