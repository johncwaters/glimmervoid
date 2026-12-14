import type { CassetteKey } from '../cassette-keys/CassetteKeys.tsx';
import { pickStrongestAttention } from '../attention-core.ts';
import type { ViewAttention, ViewPlacement } from '../view-registry-core.ts';
import { viewAttentionState } from '../view-registry-core.ts';
import { PHONE_VIEW_KEYS_MAX, VIEW_KEYS_MAX } from '#shared/settings-ranges.ts';

export const MORE_VIEW = 'more';

interface ViewEntry {
  readonly view: string;
  readonly label: string;
  readonly iconPath: string;
  readonly iconUrl: string | null;
  readonly isAvailable: boolean;
  readonly attention: ViewAttention;
  readonly placement: ViewPlacement;
}

type KeyLayout = 'desktop' | 'phone';
export type ChosenKeys = Readonly<Record<KeyLayout, readonly string[]>>;

const CHOSEN_KEYS_MAX: Readonly<Record<KeyLayout, number>> = { desktop: VIEW_KEYS_MAX, phone: PHONE_VIEW_KEYS_MAX };

export interface ViewListState {
  readonly entries: readonly ViewEntry[];
  readonly activeView: string;
  readonly dropTargetView: string | null;
  readonly isPhone: boolean;
  readonly chosenKeys: ChosenKeys;
}

export function withEntryChange(state: ViewListState, view: string, change: Partial<Omit<ViewEntry, 'view'>>): ViewListState {
  return { ...state, entries: state.entries.map((entry) => (entry.view === view ? { ...entry, ...change } : entry)) };
}

export function withEntryOrder(state: ViewListState, orderedViews: readonly string[]): ViewListState {
  const entryByView = new Map(state.entries.map((entry) => [entry.view, entry]));
  return { ...state, entries: orderedViews.flatMap((view) => entryByView.get(view) ?? []) };
}

function choosableRowsOf(state: ViewListState, layout: KeyLayout): ViewEntry[] {
  return state.entries.filter((entry) => entry.isAvailable && entry.placement[layout] === 'more');
}

function chosenViewsOf(state: ViewListState, layout: KeyLayout): readonly string[] {
  return state.chosenKeys[layout].slice(-CHOSEN_KEYS_MAX[layout]);
}

export function keyedViewsOf(state: ViewListState, layout: KeyLayout): ViewEntry[] {
  const chosenViews = chosenViewsOf(state, layout);
  return choosableRowsOf(state, layout).filter((entry) => chosenViews.includes(entry.view));
}

export function moreRowsOf(state: ViewListState): (ViewEntry & { readonly isPinned: boolean })[] {
  const layout = state.isPhone ? 'phone' : 'desktop';
  const chosenViews = chosenViewsOf(state, layout);
  return choosableRowsOf(state, layout).map((entry) => ({ ...entry, isPinned: chosenViews.includes(entry.view) }));
}

export function withPinToggled(state: ViewListState, view: string): ChosenKeys {
  const layout = state.isPhone ? 'phone' : 'desktop';
  const chosenViews = chosenViewsOf(state, layout);
  if (chosenViews.includes(view)) return { ...state.chosenKeys, [layout]: chosenViews.filter((chosenView) => chosenView !== view) };
  const shownViews = new Set(keyedViewsOf(state, layout).map((entry) => entry.view));
  const longestPinnedFirst = [...chosenViews.filter((chosenView) => !shownViews.has(chosenView)), ...chosenViews.filter((chosenView) => shownViews.has(chosenView)), view];
  return { ...state.chosenKeys, [layout]: longestPinnedFirst.slice(-CHOSEN_KEYS_MAX[layout]) };
}

export function desktopKeysOf(state: ViewListState): CassetteKey[] {
  const keyedEntries = keyedViewsOf(state, 'desktop');
  const unkeyedRows = choosableRowsOf(state, 'desktop').filter((row) => !keyedEntries.includes(row));
  const fixedEntries = state.entries.filter((entry) => entry.placement.desktop === 'key');
  const keys = [...fixedEntries.filter((entry) => entry.view !== MORE_VIEW), ...keyedEntries, ...fixedEntries.filter((entry) => entry.view === MORE_VIEW)];
  return keys.map(({ view, label, iconPath, iconUrl, attention }) => {
    const shownAttention = view === MORE_VIEW ? pickStrongestAttention(unkeyedRows.map((row) => row.attention)) : attention;
    return { id: view, label, iconPath, iconUrl, attention: viewAttentionState(shownAttention) };
  });
}

export function latchedKeyOf(state: ViewListState): string {
  return desktopKeysOf(state).find((key) => key.id === state.activeView)?.id ?? MORE_VIEW;
}
