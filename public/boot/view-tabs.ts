import { sendControlMsg } from '../control-ws.ts';
import { queryTag } from '../dom-helpers.ts';
import { onFlush } from 'solid-js';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { BOARDS_ICON_PATH } from '../svg-dom.ts';
import { HeaderTabs } from './HeaderTabs.tsx';
import { headerTabOf, withHeaderTabAttention, withHeaderTabChange, withHeaderTabOrder } from './header-tabs-core.ts';
import type { HeaderTabsState } from './header-tabs-core.ts';
import type { FeatureSurfaceSettings } from '../feature-surfaces-core.ts';
import { centerSessionQuietly, openChangesInFocus, openRequestedBoardInFocus } from '../focus-view/focus-view.ts';
import { phonePanelsFromDesktopViews } from '../phone/phone-panels-core.ts';
import { addPhonePanel, getVisiblePhoneSessionId, isPhoneShellActive, orderPhonePanels, setPhoneScreenAttention, setPhoneScreenAvailable, showPhoneScreen, showPhoneSession } from '../phone/phone-shell-gate.ts';
import { wrapIndex } from '../roving-keys-core.ts';
import { activateSettingsSection, setFeatureTabViews } from '../settings/settings-panel-bridge.ts';
import updateSettingsAction from '../state/actions/update-settings.ts';
import { isSettingsHash } from '../settings-link.ts';
import { setTraceNavigate } from '../trace-store.ts';
import { hasSession } from '../session-card/lifecycle.ts';
import { isModalOpen } from '../ui/modal-state.ts';
import { getActiveView as getSavedActiveView, setActiveView } from '../ui-prefs.ts';
import { getActiveView, uiState } from '../ui-state-core.ts';
import { createDashboardViews, createPackView, mountEagerViews, mountedViewModule, showView } from './view-registry.ts';
import { onPackPanelsChange, retirePackPanel, setPackViewOpener, showPackPanel } from '../packs/pack-views.ts';
import type { PackPanelView } from '../packs/pack-views.ts';
import type { DashboardView } from './view-registry.ts';
import { moveViewId, orderViewIds, refreshViewOnReason, refreshVisibleViews, viewAvailabilityFromSettings } from '../view-registry-core.ts';
import type { ViewAttention, ViewRefreshReason } from '../view-registry-core.ts';
import { confirmServerRestart } from '../server-power.ts';
import { activatePacksHash } from './hash-routes.ts';

function openSettings(section?: string) {
  if (section) activateSettingsSection(section);
  if (showPhoneScreen('settings')) return;
  activateView('settings', { section });
}

function openView(view: string) {
  if (showPhoneScreen(view)) return;
  activateView(view);
}

function openBoardsSurface() {
  if (showPhoneScreen('boards')) return;
  if (getActiveView() !== 'focus') activateView('focus');
  openRequestedBoardInFocus();
}

function openDisplayOfSession(sessionId: string) {
  const isAlreadyOnPhone = getVisiblePhoneSessionId() === sessionId;
  if (isAlreadyOnPhone || showPhoneSession(sessionId)) {
    showPhoneScreen('display');
    return;
  }
  centerSessionInFocus(sessionId);
}

function clearSettingsHash() {
  if (!isSettingsHash(location.hash)) return;
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
}

const headerTabsState = createSyncedSignal<HeaderTabsState>({ tabs: [], activeView: 'focus', dropTargetView: null });
const latestAttentionByView = new Map<string, ViewAttention>();

function setViewAttention(view: string, attention: ViewAttention) {
  latestAttentionByView.set(view, attention);
  setPhoneScreenAttention(view, attention);
  headerTabsState.update((state) => withHeaderTabAttention(state, view, attention));
}

const VIEW_TABS = createDashboardViews({
  onRestart: confirmServerRestart,
  openTerminal: (id) => {
    if (showPhoneSession(id)) return;
    centerSessionInFocus(id);
  },
  openReviewFile: (id, openPath) => {
    if (!hasSession(id)) return;
    if (showPhoneSession(id)) return;
    centerSessionInFocus(id);
    openChangesInFocus(openPath);
  },
  openReviews: () => {
    if (!isViewAvailable('prs')) return false;
    if (showPhoneScreen('prs')) return true;
    activateView('prs');
    return true;
  },
  setViewAttention,
});

headerTabsState.update((state) => ({
  ...state,
  tabs: VIEW_TABS.map((viewTab) => headerTabOf({ view: viewTab.view, label: viewTab.label, iconPath: viewTab.iconPath, iconUrl: null, isAvailable: !viewTab.tab.hidden, hasAttention: viewTab.attention !== undefined })),
}));
for (const [view, attention] of latestAttentionByView) headerTabsState.update((state) => withHeaderTabAttention(state, view, attention));

function currentViewOrder() {
  return VIEW_TABS.map((viewTab) => viewTab.view);
}

const DEFAULT_VIEW_ORDER = currentViewOrder();

function findViewTab(view: string) {
  return VIEW_TABS.find((viewTab) => viewTab.view === view);
}

function isViewAvailable(view: string) {
  return VIEW_TABS.some((viewTab) => viewTab.view === view && !viewTab.tab.hidden);
}

let shouldPersistActiveView = true;
let savedViewAwaitingSurface: string | null = null;
function acknowledgeViewAttention(view: string) {
  findViewTab(view)?.attention?.acknowledge();
  tellPackEngineTabSeen(view);
}

const shownPackPanelByViewId = new Map<string, PackPanelView>();

function tellPackEngineTabSeen(view: string) {
  const panel = shownPackPanelByViewId.get(view);
  if (!panel?.isAttentionRaised) return;
  sendControlMsg({ type: 'pack-panel-seen', pack: panel.pack, panelId: panel.id });
}

let unsentShownView: string | null = null;
const savedFocusByView = new Map<string, HTMLElement>();

function viewContainerFor(view: string): HTMLElement | null {
  if (isPhoneShellActive()) {
    return document.querySelector<HTMLElement>(`.phone-screen[data-screen="${CSS.escape(view)}"]`);
  }
  return findViewTab(view)?.el ?? null;
}

function viewIdForElement(element: Element): string | null {
  if (isPhoneShellActive()) {
    return element.closest<HTMLElement>('.phone-screen[data-screen]')?.dataset.screen ?? null;
  }
  return VIEW_TABS.find((viewTab) => viewTab.el?.contains(element) ?? false)?.view ?? null;
}

function recordFocusInView(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return;
  const viewId = viewIdForElement(target);
  if (!viewId) return;
  savedFocusByView.set(viewId, target);
}

function isFocusableInContainer(element: HTMLElement, container: HTMLElement): boolean {
  if (!element.isConnected || !container.contains(element)) return false;
  if (element.hasAttribute('disabled')) return false;
  return element.closest('[hidden], [inert]') === null;
}

function restoreViewFocus(view: string) {
  if (isModalOpen()) return;
  const savedElement = savedFocusByView.get(view);
  if (!savedElement) return;
  const container = viewContainerFor(view);
  if (!container || !isFocusableInContainer(savedElement, container)) return;
  savedElement.focus({ preventScroll: true });
}

function reportViewShown(view: string) {
  const isSent = sendControlMsg({ type: 'dashboard-telemetry', event: 'view_shown', properties: { view } });
  unsentShownView = isSent ? null : view;
}

function resendUnsentShownView() {
  if (unsentShownView) reportViewShown(unsentShownView);
}

function refreshViewOnShow(view: string) {
  const viewTab = findViewTab(view);
  if (!viewTab) {
    if (isPhoneShellActive()) restoreViewFocus(view);
    return;
  }
  showView(viewTab, (module) => {
    refreshViewOnReason(viewTab, module, 'shown');
    if (isPhoneShellActive()) restoreViewFocus(view);
  });
  reportViewShown(view);
}

function refreshViewsIfVisible(reason: ViewRefreshReason) {
  refreshVisibleViews(VIEW_TABS, { isPhoneShellActive: isPhoneShellActive(), activeView: getActiveView(), phoneScreen: uiState.snapshot().phoneScreen }, reason, mountedViewModule);
}

interface ActivateViewOptions {
  section?: string;
  setting?: string | null;
  persist?: boolean;
}

function centerSessionInFocus(id: string) {
  if (getActiveView() !== 'focus') activateView('focus');
  centerSessionQuietly(id);
}

function activateView(view: string, { section, setting, persist = true }: ActivateViewOptions = {}) {
  const viewTab = findViewTab(view);
  if (!viewTab || !isViewAvailable(view)) return;
  const prev = getActiveView();
  if (prev !== view) recordFocusInView(document.activeElement);
  uiState.dispatch('setActiveView', view);
  shouldPersistActiveView = persist;
  if (persist) savedViewAwaitingSurface = null;

  document.body.dataset.activeView = view;

  if (persist) setActiveView(view);
  for (const v of VIEW_TABS) {
    if (v.el) v.el.hidden = v.view !== view;
  }
  headerTabsState.update((state) => ({ ...state, activeView: view }));

  if (prev !== view) mountedViewModule(prev)?.deactivate?.();
  showView(viewTab, (module) => {
    if (getActiveView() !== view) return;
    module.activate?.();
    refreshViewOnReason(viewTab, module, 'shown');
    if (view === 'settings' && section) activateSettingsSection(section, setting ?? null);
    if (prev !== view && !(view === 'settings' && section) && !isPhoneShellActive()) restoreViewFocus(view);
  });
  reportViewShown(view);
  if (prev === 'settings' && view !== 'settings') clearSettingsHash();
  acknowledgeViewAttention(view);
}

function setSurfaceAvailable(viewTab: DashboardView, isAvailable: boolean) {
  const { view } = viewTab;
  viewTab.tab.hidden = !isAvailable;
  headerTabsState.update((state) => withHeaderTabChange(state, view, { isAvailable }));
  setPhoneScreenAvailable(view, isAvailable);
  viewTab.onAvailabilityChange?.(isAvailable);
  if (isPhoneShellActive()) return;
  if (!isAvailable && getActiveView() === view) activateView('focus');
  if (!isAvailable) return;
  if (savedViewAwaitingSurface !== view) return;
  activateView(view);
}

function applySurfaceSettings(settings: FeatureSurfaceSettings) {
  for (const { view, isAvailable } of viewAvailabilityFromSettings(VIEW_TABS, settings)) setSurfaceAvailable(view, isAvailable);
}

let lastSavedViewOrder: readonly string[] | undefined;

function applyTabOrder(savedViewOrder: readonly string[] | undefined) {
  lastSavedViewOrder = savedViewOrder;
  const orderedViewIds = orderViewIds(DEFAULT_VIEW_ORDER, savedViewOrder);
  const isAlreadyOrdered = VIEW_TABS.every((viewTab, index) => viewTab.view === orderedViewIds[index]);
  if (isAlreadyOrdered) return;
  VIEW_TABS.sort((first, second) => orderedViewIds.indexOf(first.view) - orderedViewIds.indexOf(second.view));
  headerTabsState.update((state) => withHeaderTabOrder(state, VIEW_TABS.map((viewTab) => viewTab.view)));
  orderPhonePanels(orderedViewIds);
}

function availableViewTabs() {
  return VIEW_TABS.filter((viewTab) => !viewTab.tab.hidden);
}

function isHeaderTabFocused() {
  return document.activeElement?.closest('#header-tabs [role="tab"]') != null;
}

function focusHeaderTab(view: string) {
  document.getElementById(`tab-${view}`)?.focus();
}

function stepViewTab(fromView: string, direction: number) {
  const wasHeaderTabFocused = isHeaderTabFocused();
  const availableTabs = availableViewTabs();
  const fromIndex = availableTabs.findIndex((viewTab) => viewTab.view === fromView);
  const nextView = availableTabs[wrapIndex(fromIndex, direction, availableTabs.length)].view;
  activateView(nextView);
  if (wasHeaderTabFocused) focusHeaderTab(nextView);
  return nextView;
}

function focusViewTabIfFocused(view: string) {
  if (!isHeaderTabFocused()) return;
  focusHeaderTab(view);
}

let draggedViewId: string | null = null;

function saveTabOrder(nextViewOrder: string[]) {
  void updateSettingsAction({ settings: { viewTabOrder: nextViewOrder } });
}

function dropDraggedTabOn(targetView: string) {
  const movedView = draggedViewId;
  draggedViewId = null;
  if (!movedView || movedView === targetView) return;
  const viewOrder = currentViewOrder();
  saveTabOrder(moveViewId(viewOrder, movedView, viewOrder.indexOf(targetView)));
}

function selectHeaderTabByKey(view: string) {
  activateView(view);
  onFlush(() => focusHeaderTab(view));
}

function setDropTargetView(dropTargetView: string | null) {
  headerTabsState.update((state) => (state.dropTargetView === dropTargetView ? state : { ...state, dropTargetView }));
}

function startTabDrag(view: string, event: DragEvent) {
  draggedViewId = view;
  event.dataTransfer?.setData('text/plain', view);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function dragTabOver(view: string, event: DragEvent) {
  if (!draggedViewId || draggedViewId === view) return;
  event.preventDefault();
  setDropTargetView(view);
}

function dropTabOn(view: string, event: DragEvent) {
  event.preventDefault();
  setDropTargetView(null);
  dropDraggedTabOn(view);
}

const PACK_VIEW_PREFIX = 'pack:';

function addPackView(panel: PackPanelView): DashboardView {
  const viewTab = createPackView(panel);
  VIEW_TABS.push(viewTab);
  DEFAULT_VIEW_ORDER.push(viewTab.view);
  const packTab = headerTabOf({ view: viewTab.view, label: panel.label, iconPath: BOARDS_ICON_PATH, iconUrl: panel.iconUrl ?? null, isAvailable: !viewTab.tab.hidden, hasAttention: true });
  headerTabsState.update((state) => ({ ...state, tabs: [...state.tabs, packTab] }));
  for (const phonePanel of phonePanelsFromDesktopViews([viewTab])) addPhonePanel({ ...phonePanel, iconUrl: panel.iconUrl ?? null });
  return viewTab;
}

function isViewOnScreen(view: string): boolean {
  return isPhoneShellActive() ? uiState.snapshot().phoneScreen === view : getActiveView() === view;
}

function syncPackViews(panels: readonly PackPanelView[]) {
  const shownViewIds = new Set(panels.map((panel) => panel.viewId));
  for (const viewTab of VIEW_TABS) {
    if (!viewTab.view.startsWith(PACK_VIEW_PREFIX) || shownViewIds.has(viewTab.view)) continue;
    retirePackPanel(viewTab.view);
    setSurfaceAvailable(viewTab, false);
  }
  for (const panel of panels) {
    const viewTab = findViewTab(panel.viewId) ?? addPackView(panel);
    const shownPanel = shownPackPanelByViewId.get(panel.viewId);
    if (shownPanel && (shownPanel.label !== panel.label || shownPanel.iconUrl !== panel.iconUrl)) headerTabsState.update((state) => withHeaderTabChange(state, viewTab.view, { label: panel.label, iconUrl: panel.iconUrl ?? null }));
    shownPackPanelByViewId.set(panel.viewId, panel);
    showPackPanel(panel);
    setViewAttention(panel.viewId, panel.isAttentionRaised);
    if (panel.isAttentionRaised && !shownPanel?.isAttentionRaised && isViewOnScreen(panel.viewId)) tellPackEngineTabSeen(panel.viewId);
    setSurfaceAvailable(viewTab, true);
  }
  applyTabOrder(lastSavedViewOrder);
}

function selectInitialView() {
  if (activatePacksHash(location.hash)) return;
  const savedView = getSavedActiveView();
  const isInitialSettingsLink = isSettingsHash(location.hash);
  if (isInitialSettingsLink) {
    activateSettingsSection(null, null, location.hash);
    activateView('settings', { persist: false });
  }
  if (isInitialSettingsLink) return;
  const canRestoreSavedView = isViewAvailable(savedView);
  if (!canRestoreSavedView) savedViewAwaitingSurface = savedView;
  activateView(canRestoreSavedView ? savedView : 'focus', { persist: canRestoreSavedView });
}

function restoreDesktopViews() {
  const restoredView = getActiveView();
  activateView(isViewAvailable(restoredView) ? restoredView : 'focus', { persist: shouldPersistActiveView });
}

function mountViewTabs() {
  setFeatureTabViews(VIEW_TABS);
  mountEagerViews(VIEW_TABS);

  for (const viewTab of VIEW_TABS) {
    if (!viewTab.gate) continue;
    setSurfaceAvailable(viewTab, false);
    if ('subscribe' in viewTab.gate) viewTab.gate.subscribe((isAvailable) => setSurfaceAvailable(viewTab, isAvailable));
  }

  setTraceNavigate(() => {
    if (!isViewAvailable('trace')) return;
    if (showPhoneScreen('trace')) return;
    activateView('trace');
  });

  document.addEventListener('focusin', (event) => recordFocusInView(event.target));
  mountIsland(queryTag(document, '#header-tabs-host', 'div'), () => HeaderTabs({
    state: headerTabsState.read,
    onKeySelect: selectHeaderTabByKey,
    onClickSelect: (view) => activateView(view),
    onDragStart: startTabDrag,
    onDragOver: dragTabOver,
    onDragLeave: () => setDropTargetView(null),
    onDrop: dropTabOn,
    onDragEnd: () => { draggedViewId = null; },
  }));
  selectInitialView();
  onPackPanelsChange(syncPackViews);
  setPackViewOpener(openView);
}

export {
  VIEW_TABS,
  acknowledgeViewAttention,
  activateView,
  applySurfaceSettings,
  applyTabOrder,
  centerSessionInFocus,
  clearSettingsHash,
  focusViewTabIfFocused,
  mountViewTabs,
  openBoardsSurface,
  openDisplayOfSession,
  openSettings,
  refreshViewOnShow,
  refreshViewsIfVisible,
  resendUnsentShownView,
  restoreDesktopViews,
  stepViewTab,
};
