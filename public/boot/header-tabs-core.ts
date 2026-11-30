import type { TabItem } from '../ui/tabs-core.ts';
import type { ViewAttention } from '../view-registry-core.ts';
import { viewAttentionState } from '../view-registry-core.ts';

export interface HeaderTab extends TabItem {
  readonly label: string;
  readonly iconPath: string;
  readonly iconUrl: string | null;
  readonly isAvailable: boolean;
  readonly hasAttention: boolean;
  readonly isAttentionActive: boolean;
  readonly attentionLevel: string | null;
}

export interface HeaderTabsState {
  readonly tabs: readonly HeaderTab[];
  readonly activeView: string;
  readonly dropTargetView: string | null;
}

interface HeaderTabSource {
  readonly view: string;
  readonly label: string;
  readonly iconPath: string;
  readonly iconUrl: string | null;
  readonly isAvailable: boolean;
  readonly hasAttention: boolean;
}

export function headerTabOf(source: HeaderTabSource): HeaderTab {
  return {
    value: source.view,
    triggerId: `tab-${source.view}`,
    panelId: `view-${source.view}`,
    label: source.label,
    iconPath: source.iconPath,
    iconUrl: source.iconUrl,
    isAvailable: source.isAvailable,
    hasAttention: source.hasAttention,
    isAttentionActive: false,
    attentionLevel: null,
  };
}

export function withHeaderTabChange(state: HeaderTabsState, view: string, change: Partial<Omit<HeaderTab, keyof TabItem>>): HeaderTabsState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.value === view ? { ...tab, ...change } : tab)) };
}

export function withHeaderTabAttention(state: HeaderTabsState, view: string, attention: ViewAttention): HeaderTabsState {
  const { isActive, level } = viewAttentionState(attention);
  return withHeaderTabChange(state, view, { isAttentionActive: isActive, attentionLevel: level });
}

export function withHeaderTabOrder(state: HeaderTabsState, orderedViews: readonly string[]): HeaderTabsState {
  const tabByView = new Map(state.tabs.map((tab) => [tab.value, tab]));
  return { ...state, tabs: orderedViews.flatMap((view) => tabByView.get(view) ?? []) };
}

export function availableHeaderTabsOf(tabs: readonly HeaderTab[]): HeaderTab[] {
  return tabs.filter((tab) => tab.isAvailable);
}
