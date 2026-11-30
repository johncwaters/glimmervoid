import type { Pane } from '#shared/contracts/focus-layout.ts';
import type { RosterGroup } from './roster-groups-core.ts';

export interface RosterGroupHeaderModel {
  key: string;
  label: string;
  projectPath: string | null;
  sessionCount: number;
  isFolded: boolean;
  hasWaitingSession: boolean;
}

export const ARCHIVED_BOARDS_ITEM = 'archived-boards';
export const UNSPLIT_SLOT_ITEM = 'unsplit-slot';

export type RailItem<RowNode> = RowNode | typeof ARCHIVED_BOARDS_ITEM | typeof UNSPLIT_SLOT_ITEM;

export interface FocusRailGroup<RowNode> extends RosterGroupHeaderModel {
  items: readonly RailItem<RowNode>[];
  archivedNodes: readonly RowNode[];
}

export type DropSide = 'before' | 'after';

export type RowDrop =
  | { kind: 'attach-shell'; shellId: string }
  | { kind: 'split-board' }
  | { kind: 'reorder' }
  | { kind: 'none' };

const GROUP_HEADER_SELECTOR = '.session-group-header';
const ADD_SESSION_SELECTOR = '[data-action="add-group-session"]';

interface ClosestTarget {
  closest: (selector: string) => { dataset?: { key?: string } } | null;
}

function canFindClosest(target: unknown): target is ClosestTarget {
  return typeof target === 'object' && target !== null && 'closest' in target && typeof target.closest === 'function';
}

export function foldPressedGroupKey(target: unknown): string | null {
  if (!canFindClosest(target) || target.closest(ADD_SESSION_SELECTOR)) return null;
  const header = target.closest(GROUP_HEADER_SELECTOR);
  return header?.dataset?.key || null;
}

export function rosterGroupHeaderModel(group: RosterGroup<unknown>, { isFolded = false, hasWaitingSession = false }: { isFolded?: boolean; hasWaitingSession?: boolean } = {}): RosterGroupHeaderModel {
  return { key: group.key, label: group.label, projectPath: group.projectPath, sessionCount: group.rows.length, isFolded, hasWaitingSession };
}

export function groupHeaderAttributes(group: RosterGroupHeaderModel) {
  return {
    key: group.key,
    path: group.projectPath ?? '',
    label: group.label,
    folded: String(group.isFolded),
    waiting: String(group.isFolded && group.hasWaitingSession),
    expanded: group.isFolded ? 'false' as const : 'true' as const,
    count: String(group.sessionCount),
    isCountHidden: group.sessionCount === 0,
    isAddHidden: group.projectPath === null,
  };
}

export function railItemsOf<RowNode>(sessionNodes: readonly RowNode[], activeBoardNodes: readonly RowNode[], hasArchivedBoards: boolean, unsplitAfter: RowNode | null): RailItem<RowNode>[] {
  const rowItems = sessionNodes.flatMap((node): RailItem<RowNode>[] => (node === unsplitAfter ? [node, UNSPLIT_SLOT_ITEM] : [node]));
  return [...rowItems, ...activeBoardNodes, ...(hasArchivedBoards ? [ARCHIVED_BOARDS_ITEM] as const : [])];
}

export function foldedKeysAfterToggle(storedFoldedKeys: readonly string[], projectKey: string, isFoldedNow: boolean): string[] {
  const otherKeys = [...new Set(storedFoldedKeys)].filter((key) => key !== projectKey);
  return isFoldedNow ? otherKeys : [...otherKeys, projectKey];
}

export function memberPaneNamed(member: string | undefined): Pane {
  if (member === 'board' || member === 'shell') return member;
  return 'terminal';
}

export function dropSideOf({ top, height }: { top: number; height: number }, pointerY: number): DropSide {
  return pointerY < top + height / 2 ? 'before' : 'after';
}

export function decideRowDrop({ isBoardDrag, draggedSessionId, canAttachShell, canReorder }: { isBoardDrag: boolean; draggedSessionId: string | null; canAttachShell: boolean; canReorder: boolean }): RowDrop {
  if (draggedSessionId && canAttachShell) return { kind: 'attach-shell', shellId: draggedSessionId };
  if (isBoardDrag) return { kind: 'split-board' };
  if (draggedSessionId && canReorder) return { kind: 'reorder' };
  return { kind: 'none' };
}

export function arrowStep(event: { key: string; altKey: boolean; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): 1 | -1 | null {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  if (event.key === 'ArrowDown') return 1;
  return event.key === 'ArrowUp' ? -1 : null;
}
