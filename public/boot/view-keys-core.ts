import type { CassetteKey } from '../cassette-keys/CassetteKeys.tsx';
import { pickStrongestAttention } from '../attention-core.ts';
import type { ViewAttention, ViewPlacement } from '../view-registry-core.ts';
import { viewAttentionState } from '../view-registry-core.ts';

export const MORE_VIEW = 'more';

export interface ViewEntry {
  readonly view: string;
  readonly label: string;
  readonly iconPath: string;
  readonly iconUrl: string | null;
  readonly isAvailable: boolean;
  readonly attention: ViewAttention;
  readonly placement: ViewPlacement;
}

export interface ViewListState {
  readonly entries: readonly ViewEntry[];
  readonly activeView: string;
  readonly dropTargetView: string | null;
  readonly isPhone: boolean;
}

export function withEntryChange(state: ViewListState, view: string, change: Partial<Omit<ViewEntry, 'view'>>): ViewListState {
  return { ...state, entries: state.entries.map((entry) => (entry.view === view ? { ...entry, ...change } : entry)) };
}

export function withEntryOrder(state: ViewListState, orderedViews: readonly string[]): ViewListState {
  const entryByView = new Map(state.entries.map((entry) => [entry.view, entry]));
  return { ...state, entries: orderedViews.flatMap((view) => entryByView.get(view) ?? []) };
}

function desktopMoreRowsOf(state: ViewListState): ViewEntry[] {
  return state.entries.filter((entry) => entry.isAvailable && entry.placement.desktop === 'more');
}

export function moreRowsOf(state: ViewListState): ViewEntry[] {
  if (!state.isPhone) return desktopMoreRowsOf(state);
  return state.entries.filter((entry) => entry.isAvailable && entry.placement.phone === 'more');
}

export function desktopKeysOf(state: ViewListState): CassetteKey[] {
  const keyed = state.entries.filter((entry) => entry.isAvailable && entry.placement.desktop === 'key');
  const moreLast = [...keyed.filter((entry) => entry.view !== MORE_VIEW), ...keyed.filter((entry) => entry.view === MORE_VIEW)];
  return moreLast.map(({ view, label, iconPath, iconUrl, attention }) => {
    const shownAttention = view === MORE_VIEW ? pickStrongestAttention(desktopMoreRowsOf(state).map((row) => row.attention)) : attention;
    return { id: view, label, iconPath, iconUrl, attention: viewAttentionState(shownAttention) };
  });
}

export function latchedKeyOf(state: ViewListState): string {
  const shownEntry = state.entries.find((entry) => entry.view === state.activeView);
  return shownEntry?.placement.desktop === 'key' ? shownEntry.view : MORE_VIEW;
}
