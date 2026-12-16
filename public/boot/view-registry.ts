import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { queryTag } from '../dom-helpers.ts';
import { FEATURE_SURFACE_RULES } from '../feature-surfaces-core.ts';
import { activateFocusView, deactivateFocusView, mountFocusView, reopenFocusBoard } from '../focus-view/focus-view.ts';
import type { RailParts } from '../focus-view/FocusRail.tsx';
import { setArenaNavigation } from '../arena/race-store.ts';
import { applyMyPrsConnectionState } from '../github/my-prs-store.ts';
import { acknowledgeReviewQueueAttention, setReviewQueueActivityCallback, setReviewQueueNavigation } from '../github/review-queue-store.ts';
import { acknowledgeRadarAttention, setRadarActivityCallback, setRadarTraceOpener } from '../radar/radar-store.ts';
import { onDebugModeChanged } from '../session-card/card-debug.ts';
import { setSettingsRestartHandler } from '../settings/settings-panel-bridge.ts';
import { applyTeamReviewConnectionState } from '../github/team-review-store.ts';
import { applyTraceConnectionState, openTraceForSession } from '../trace-store.ts';
import { setOpenInReview } from '../whiteboard/board-store.ts';
import { ARENA_ICON_PATH, BOARDS_ICON_PATH, DISPLAY_ICON_PATH, FOCUS_ICON_PATH, MORE_ICON_PATH, PACKS_ICON_PATH, RADAR_ICON_PATH, REVIEWS_ICON_PATH, SETTINGS_ICON_PATH, TRACE_ICON_PATH, USAGE_ICON_PATH } from '../svg-dom.ts';
import { acknowledgeUsageAttention, applyUsageConnectionState, setUsageActivityCallback, setUsageNavigation } from '../usage/usage-store.ts';
import { packPanelModule } from '../packs/pack-views.ts';
import type { PackPanelView } from '../packs/pack-views.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import { createViewLoader, shouldReloadAfterPreloadError } from '../view-registry-core.ts';
import type { PrimaryView, PrimaryViewDefinition, ViewAttention, ViewModule, ViewPlacement } from '../view-registry-core.ts';
import { MORE_VIEW } from './view-keys-core.ts';
import { mountViewPanel } from './ViewPanel.tsx';
import { clock } from '#shared/clock.ts';

interface ViewRegistryActions {
  onRestart: () => void;
  openTerminal: (id: string) => void;
  openReviewFile: (id: string, openPath: string) => void;
  openReviews: () => boolean;
  setViewAttention: (view: string, attention: ViewAttention) => void;
  showFocus: () => void;
  mountMoreScreen: (panel: HTMLElement) => void;
}

export type DashboardView = PrimaryView<HTMLElement> & { tab: { hidden: boolean } };

const PRELOAD_RELOAD_KEY = 'glimmervoid:preload-error-reload-at';
const PRELOAD_RELOAD_WINDOW_MS = 30_000;
const PREFETCH_FALLBACK_DELAY_MS = 1000;

const IN_MORE: ViewPlacement = { desktop: 'more', phone: 'more' };

const viewLoader = createViewLoader<HTMLElement>();

export function showView(view: DashboardView, onShown: (module: ViewModule<HTMLElement>) => void): void {
  const mountedModule = viewLoader.mountedModuleOf(view.view);
  if (mountedModule) {
    onShown(mountedModule);
    return;
  }
  void viewLoader.show(view).then(onShown).catch((error: unknown) => {
    reportToServerLog('view', `${view.view} failed to show: ${describeFailure(error)}`);
    throw error;
  });
}

export function mountedViewModule(view: string): ViewModule<HTMLElement> | null {
  return viewLoader.mountedModuleOf(view);
}

export function mountEagerViews(views: readonly DashboardView[]): void {
  viewLoader.mountEagerViews(views);
}

export function isAvailableOnDesktop(view: DashboardView): boolean {
  return !view.tab.hidden && view.placement.desktop !== 'none';
}

export function prefetchViewsWhenIdle(views: readonly DashboardView[]): void {
  const prefetchAvailableViews = () => {
    void viewLoader.prefetch(views.filter(isAvailableOnDesktop));
  };
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(prefetchAvailableViews);
    return;
  }
  setTimeout(prefetchAvailableViews, PREFETCH_FALLBACK_DELAY_MS);
}

function reloadOnceWithinWindow(storage: Storage): void {
  const nowMs = clock.nowMs();
  if (!shouldReloadAfterPreloadError(storage.getItem(PRELOAD_RELOAD_KEY), nowMs, PRELOAD_RELOAD_WINDOW_MS)) return;
  storage.setItem(PRELOAD_RELOAD_KEY, String(nowMs));
  location.reload();
}

export function reloadOnceOnPreloadError(readStorage: () => Storage): void {
  window.addEventListener('vite:preloadError', () => reloadOnceWithinWindow(readStorage()));
}

export function reloadOnceIfBundleRetired(entryChunkUrl: string, readStorage: () => Storage): void {
  fetch(entryChunkUrl, { method: 'HEAD', cache: 'no-store' })
    .then((response) => {
      if (response.status !== 404) return;
      reloadOnceWithinWindow(readStorage());
    })
    .catch(() => {});
}

function buildDashboardView(definition: PrimaryViewDefinition<HTMLElement>, setViewAttention: ViewRegistryActions['setViewAttention']): DashboardView {
  const main = queryTag(document, '#app-main', 'main');
  const panelId = `view-${definition.view}`;
  const hasPanelChrome = definition.hasPanelChrome !== false;
  const existingPanel = document.getElementById(panelId);
  const panel = existingPanel ?? mountViewPanel(main, {
    id: panelId,
    panelClass: definition.panelClass,
    hasPanelChrome,
    label: definition.label,
  });
  if (existingPanel) {
    existingPanel.classList.add(definition.panelClass);
    existingPanel.setAttribute('role', 'region');
    existingPanel.setAttribute('aria-label', definition.label);
    existingPanel.hidden = true;
    if (!existingPanel.parentElement) main.append(existingPanel);
    existingPanel.classList.toggle('view-panel', hasPanelChrome);
  }
  if (definition.attention) definition.attention.subscribe((attention) => setViewAttention(definition.view, attention));
  return { ...definition, tab: { hidden: definition.gate !== undefined }, el: panel };
}

export function createPackView(panel: PackPanelView): DashboardView {
  return buildDashboardView({ view: panel.viewId, label: panel.label, iconPath: BOARDS_ICON_PATH, panelClass: 'pack-panel-view', placement: IN_MORE, hasPanelChrome: false, module: packPanelModule(panel) }, () => {});
}

function subscribePackApprovals(notify: (attention: ViewAttention) => void): void {
  const notifyPending = () => notify(packsSnapshot()?.packs.some((row) => row.state === 'pending') ?? false);
  watchPacksCollection(notifyPending);
  notifyPending();
}

function railPartsInPage(): RailParts {
  return {
    brand: queryTag(document, '#rail-brand', 'div'),
    viewKeys: queryTag(document, '#view-keys-host', 'div'),
    gestures: queryTag(document, '#rail-gestures', 'div'),
    tools: queryTag(document, '#rail-tools', 'div'),
  };
}

export function createDashboardViews(actions: ViewRegistryActions): DashboardView[] {
  setReviewQueueNavigation({ openTerminal: actions.openTerminal, openReviews: actions.openReviews });
  setArenaNavigation({ openTerminal: actions.openTerminal });
  setUsageNavigation({ openTerminal: actions.openTerminal });
  setSettingsRestartHandler(actions.onRestart);
  setOpenInReview(actions.openReviewFile);
  const definitions: PrimaryViewDefinition<HTMLElement>[] = [
    { view: 'focus', label: 'Focus', iconPath: FOCUS_ICON_PATH, panelClass: 'focus-view', placement: { desktop: 'key', phone: 'own-screen' }, hasPanelChrome: false, refreshOn: ['connected'], module: { mount: () => mountFocusView({ railHost: document.getElementById('focus-rail-host'), center: document.getElementById('focus-center'), resizer: document.getElementById('focus-rail-resizer'), railParts: railPartsInPage(), showFocus: actions.showFocus }), activate: activateFocusView, deactivate: deactivateFocusView, refresh: reopenFocusBoard } },
    { view: 'prs', label: 'Reviews', iconPath: REVIEWS_ICON_PATH, panelClass: 'pr-view', placement: IN_MORE, gate: { fromSettings: FEATURE_SURFACE_RULES.teamReview }, load: () => import('../github/review-queue-panel.ts').then((panel) => panel.view), refreshOn: ['shown'], attention: { subscribe: setReviewQueueActivityCallback, acknowledge: acknowledgeReviewQueueAttention }, onConnectionChange: (isConnected) => {
      applyMyPrsConnectionState(isConnected);
      applyTeamReviewConnectionState(isConnected);
    } },
    { view: 'usage', label: 'Usage', iconPath: USAGE_ICON_PATH, panelClass: 'usage-view', placement: IN_MORE, gate: { fromSettings: FEATURE_SURFACE_RULES.usage }, load: () => import('../usage/usage-panel.ts').then((panel) => panel.view), attention: { subscribe: setUsageActivityCallback, acknowledge: acknowledgeUsageAttention }, onConnectionChange: applyUsageConnectionState, refreshOn: ['shown', 'connected', 'usage-sessions'] },
    { view: 'radar', label: 'Radar', iconPath: RADAR_ICON_PATH, panelClass: 'radar-view', placement: IN_MORE, gate: { fromSettings: FEATURE_SURFACE_RULES.posthog }, load: () => import('../radar/radar-panel.ts').then((panel) => panel.view), attention: { subscribe: setRadarActivityCallback, acknowledge: acknowledgeRadarAttention } },
    { view: 'display', label: 'Display', iconPath: DISPLAY_ICON_PATH, placement: { desktop: 'none', phone: 'more' }, panelClass: 'phone-display-view', hasPanelChrome: false, load: () => import('../phone/DisplayScreen.tsx').then((panel) => panel.view), refreshOn: ['shown', 'snapshot', 'session-removed', 'session-renamed', 'session-displays-changed', 'session-displays-snapshot', 'session-docs-changed', 'session-docs-snapshot'] },
    { view: 'boards', label: 'Board', iconPath: BOARDS_ICON_PATH, placement: IN_MORE, panelClass: 'boards-screen', hasPanelChrome: false, load: () => import('../whiteboard/boards-view.ts').then((panel) => panel.view), refreshOn: ['shown', 'connected'] },
    { view: 'trace', label: 'Trace', iconPath: TRACE_ICON_PATH, panelClass: 'trace-view', placement: IN_MORE, gate: { subscribe: onDebugModeChanged }, load: () => import('../trace-panel.ts').then((panel) => panel.view), refreshOn: ['shown'], onAvailabilityChange: (isAvailable) => setRadarTraceOpener(isAvailable ? openTraceForSession : null), onConnectionChange: applyTraceConnectionState },
    { view: 'benchmarks', label: 'Arena', iconPath: ARENA_ICON_PATH, panelClass: 'arena-view', placement: IN_MORE, load: () => import('../arena/arena-panel.ts').then((panel) => panel.view) },
    { view: 'packs', label: 'Packs', iconPath: PACKS_ICON_PATH, panelClass: 'packs-view', placement: IN_MORE, load: () => import('../packs/packs-catalog.ts').then((panel) => panel.view), attention: { subscribe: subscribePackApprovals, acknowledge: () => {} } },
    { view: 'settings', label: 'Settings', iconPath: SETTINGS_ICON_PATH, panelClass: 'settings-view', placement: IN_MORE, hasPanelChrome: false, load: () => import('../settings/SettingsPanel.tsx').then((panel) => panel.view), refreshOn: ['shown', 'connected', 'hooks-updated'] },
    { view: MORE_VIEW, label: 'More', iconPath: MORE_ICON_PATH, panelClass: 'more-view', placement: { desktop: 'key', phone: 'key' }, hasPanelChrome: false, module: { mount: actions.mountMoreScreen } },
  ];

  return definitions.map((definition) => buildDashboardView(definition, actions.setViewAttention));
}
