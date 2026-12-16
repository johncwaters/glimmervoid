import { sendControlMsg } from '../control-ws.ts';
import { queryTag } from '../dom-helpers.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { CassetteKeys } from '../cassette-keys/CassetteKeys.tsx';
import { MoreScreen } from './MoreScreen.tsx';
import { MORE_VIEW, desktopKeysOf, keyedViewsOf, latchedKeyOf, moreRowsOf, withEntryChange, withEntryOrder, withPinToggled } from './view-keys-core.ts';
import type { ChosenKeys, ViewListState } from './view-keys-core.ts';
import type { FeatureSurfaceSettings } from '../feature-surfaces-core.ts';
import { centerSessionQuietly, openChangesInFocus, openGlobalBoardInFocus, openRequestedBoardInFocus, refreshFocusRoster } from '../focus-view/focus-view.ts';
import { phonePanelsFromDesktopViews } from '../phone/phone-panels-core.ts';
import { addPhonePanel, getVisiblePhoneSessionId, isPhoneShellActive, orderPhonePanels, setPhoneKeys, setPhoneScreenAttention, setPhoneScreenAvailable, showPhoneScreen, showPhoneSession } from '../phone/phone-shell-gate.ts';
import { isPhoneLayout, onLayoutChange } from '../form-factor.ts';
import { wrapIndex } from '../roving-keys-core.ts';
import { activateSettingsSection, setFeatureTabViews } from '../settings/settings-panel-bridge.ts';
import updateSettingsAction from '../state/actions/update-settings.ts';
import { isSettingsHash } from '../settings-link.ts';
import { setTraceNavigate } from '../trace-store.ts';
import { hasSession } from '../session-card/lifecycle.ts';
import { isModalOpen } from '../ui/modal-state.ts';
import { getActiveView as getSavedActiveView, setActiveView } from '../ui-prefs.ts';
import { getActiveView, uiState } from '../ui-state-core.ts';
import { createDashboardViews, createPackView, isAvailableOnDesktop, mountEagerViews, mountedViewModule, showView } from './view-registry.ts';
import { onPackPanelsChange, retirePackPanel, setPackViewOpener, showPackPanel } from '../packs/pack-views.ts';
import type { PackPanelView } from '../packs/pack-views.ts';
import type { DashboardView } from './view-registry.ts';
import { moveViewId, orderViewIds, refreshViewOnReason, refreshVisibleViews, viewAvailabilityFromSettings } from '../view-registry-core.ts';
import type { ViewAttention, ViewRefreshReason } from '../view-registry-core.ts';
import { PHONE_VIEW_KEYS_DEFAULT, VIEW_KEYS_DEFAULT } from '#shared/settings-ranges.ts';
import { confirmServerRestart } from '../server-power.ts';
import { activatePacksHash, activateSessionHash } from './hash-routes.ts';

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

const viewList = createSyncedSignal<ViewListState>({ entries: [], activeView: 'focus', dropTargetView: null, isPhone: false, chosenKeys: { desktop: VIEW_KEYS_DEFAULT, phone: PHONE_VIEW_KEYS_DEFAULT } });
const latestAttentionByView = new Map<string, ViewAttention>();

function setViewAttention(view: string, attention: ViewAttention) {
  latestAttentionByView.set(view, attention);
  setPhoneScreenAttention(view, attention);
  viewList.update((state) => withEntryChange(state, view, { attention }));
}

function mountMoreScreen(panel: HTMLElement) {
  mountIsland(panel, () => MoreScreen({
    get rows() { return moreRowsOf(viewList.read()); },
    get dropTargetView() { return viewList.read().dropTargetView; },
    onOpen: openView,
    onTogglePin: togglePin,
    onDragStart: startRowDrag,
    onDragOver: dragRowOver,
    onDragLeave: () => setDropTargetView(null),
    onDrop: dropRowOn,
    onDragEnd: () => { draggedViewId = null; },
  }));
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
  showFocus: () => activateView('focus'),
  mountMoreScreen,
});

viewList.update((state) => ({ ...state, entries: VIEW_TABS.map((viewTab) => entryOf(viewTab, null)) }));

function entryOf(viewTab: DashboardView, iconUrl: string | null) {
  return {
    view: viewTab.view,
    label: viewTab.label,
    iconPath: viewTab.iconPath,
    iconUrl,
    isAvailable: !viewTab.tab.hidden,
    attention: latestAttentionByView.get(viewTab.view) ?? null,
    placement: viewTab.placement,
  };
}

function currentViewOrder() {
  return VIEW_TABS.map((viewTab) => viewTab.view);
}

const DEFAULT_VIEW_ORDER = currentViewOrder();

function findViewTab(view: string) {
  return VIEW_TABS.find((viewTab) => viewTab.view === view);
}

function isViewAvailable(view: string) {
  return VIEW_TABS.some((viewTab) => viewTab.view === view && isAvailableOnDesktop(viewTab));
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
interface SavedFocus {
  element: HTMLElement;
  isFocusRingShown: boolean;
}

const savedFocusByView = new Map<string, SavedFocus>();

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
  savedFocusByView.set(viewId, { element: target, isFocusRingShown: target.matches(':focus-visible') });
}

function isFocusableInContainer(element: HTMLElement, container: HTMLElement): boolean {
  if (!element.isConnected || !container.contains(element)) return false;
  if (element.hasAttribute('disabled')) return false;
  return element.closest('[hidden], [inert]') === null;
}

function restoreViewFocus(view: string) {
  if (isModalOpen()) return;
  const savedFocus = savedFocusByView.get(view);
  if (!savedFocus) return;
  const container = viewContainerFor(view);
  if (!container || !isFocusableInContainer(savedFocus.element, container)) return;
  savedFocus.element.focus({ preventScroll: true, focusVisible: savedFocus.isFocusRingShown });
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
  if (opensInFocus(view)) {
    void openGlobalBoardInFocus();
    return;
  }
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
  viewList.update((state) => ({ ...state, activeView: view }));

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
  viewList.update((state) => withEntryChange(state, view, { isAvailable }));
  setPhoneScreenAvailable(view, isAvailable);
  syncPhoneKeys();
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
  viewList.update((state) => withEntryOrder(state, VIEW_TABS.map((viewTab) => viewTab.view)));
  orderPhonePanels(orderedViewIds);
  syncPhoneKeys();
}

function availableViewTabs() {
  return VIEW_TABS.filter(isAvailableOnDesktop);
}

function opensInFocus(view: string): boolean {
  return view === 'boards' && !isPhoneShellActive();
}

function stepView(fromView: string, direction: number) {
  const availableTabs = availableViewTabs().filter((viewTab) => !opensInFocus(viewTab.view));
  const fromIndex = availableTabs.findIndex((viewTab) => viewTab.view === fromView);
  activateView(availableTabs[wrapIndex(fromIndex, direction, availableTabs.length)].view);
}

function syncPhoneKeys() {
  setPhoneKeys(keyedViewsOf(viewList.peek(), 'phone').map(({ view, label, iconPath, iconUrl }) => ({ id: view, label, iconPath, iconUrl })));
}

function applyChosenKeys(chosenKeys: ChosenKeys) {
  viewList.update((state) => ({ ...state, chosenKeys }));
  syncPhoneKeys();
}

function togglePin(view: string) {
  const { desktop, phone } = withPinToggled(viewList.peek(), view);
  void updateSettingsAction({ settings: viewList.peek().isPhone ? { phoneViewKeys: [...phone] } : { viewKeys: [...desktop] } });
}

let draggedViewId: string | null = null;

function saveTabOrder(nextViewOrder: string[]) {
  void updateSettingsAction({ settings: { viewTabOrder: nextViewOrder } });
}

function dropDraggedRowOn(targetView: string) {
  const movedView = draggedViewId;
  draggedViewId = null;
  if (!movedView || movedView === targetView) return;
  const viewOrder = currentViewOrder().filter((view) => view !== MORE_VIEW);
  saveTabOrder(moveViewId(viewOrder, movedView, viewOrder.indexOf(targetView)));
}

function setDropTargetView(dropTargetView: string | null) {
  viewList.update((state) => (state.dropTargetView === dropTargetView ? state : { ...state, dropTargetView }));
}

function startRowDrag(view: string, event: DragEvent) {
  draggedViewId = view;
  event.dataTransfer?.setData('text/plain', view);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function dragRowOver(view: string, event: DragEvent) {
  if (!draggedViewId || draggedViewId === view) return;
  event.preventDefault();
  setDropTargetView(view);
}

function dropRowOn(view: string, event: DragEvent) {
  event.preventDefault();
  setDropTargetView(null);
  dropDraggedRowOn(view);
}

const PACK_VIEW_PREFIX = 'pack:';

function addPackView(panel: PackPanelView): DashboardView {
  const viewTab = createPackView(panel);
  VIEW_TABS.push(viewTab);
  DEFAULT_VIEW_ORDER.push(viewTab.view);
  const packEntry = entryOf(viewTab, panel.iconUrl ?? null);
  viewList.update((state) => ({ ...state, entries: [...state.entries, packEntry] }));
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
    if (shownPanel && (shownPanel.label !== panel.label || shownPanel.iconUrl !== panel.iconUrl)) viewList.update((state) => withEntryChange(state, viewTab.view, { label: panel.label, iconUrl: panel.iconUrl ?? null }));
    shownPackPanelByViewId.set(panel.viewId, { ...panel });
    showPackPanel(panel);
    setViewAttention(panel.viewId, panel.isAttentionRaised);
    if (panel.isAttentionRaised && !shownPanel?.isAttentionRaised && isViewOnScreen(panel.viewId)) tellPackEngineTabSeen(panel.viewId);
    setSurfaceAvailable(viewTab, true);
  }
  applyTabOrder(lastSavedViewOrder);
}

function selectInitialView() {
  if (activatePacksHash(location.hash)) return;
  if (activateSessionHash(location.hash)) {
    activateView('focus', { persist: false });
    return;
  }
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
  refreshFocusRoster();
}

function syncMoreRowsToLayout() {
  viewList.update((state) => ({ ...state, isPhone: isPhoneLayout() }));
}

function mountViewTabs() {
  syncMoreRowsToLayout();
  onLayoutChange(syncMoreRowsToLayout);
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
  mountIsland(queryTag(document, '#view-keys-host', 'div'), () => CassetteKeys({
    label: 'Primary views',
    idPrefix: 'view-key',
    get keys() { return desktopKeysOf(viewList.read()); },
    get latchedId() { return latchedKeyOf(viewList.read()); },
    onPress: activateView,
  }));
  selectInitialView();
  onPackPanelsChange(syncPackViews);
  setPackViewOpener(openView);
}

export {
  VIEW_TABS,
  acknowledgeViewAttention,
  activateView,
  applyChosenKeys,
  applySurfaceSettings,
  applyTabOrder,
  centerSessionInFocus,
  clearSettingsHash,
  mountViewTabs,
  openBoardsSurface,
  openDisplayOfSession,
  openSettings,
  refreshViewOnShow,
  refreshViewsIfVisible,
  resendUnsentShownView,
  restoreDesktopViews,
  stepView,
};
