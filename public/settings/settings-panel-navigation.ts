import { flush } from 'solid-js';
import { loadCustomSounds, resolveSoundId } from '../alert-sound.ts';
import { onAgentAccountsChanged, refreshAgentAccounts } from '../agent-logins.ts';
import { UPDATES_SECTION_ID } from '../feature-surfaces-core.ts';
import { isPhoneLayout, onLayoutChange } from '../form-factor.ts';
import { listedCameraId, loadCameras, onCamerasChange } from '../gestures/camera-list.ts';
import { onSoundEnabledChange } from '../mute-button.ts';
import { parseSettingsSearchHash, settingsSearchHash } from '../settings-link.ts';
import { requestHooksReport } from '../state/collections/hooks.ts';
import { onSettingsPayloadChanged, settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { isLiteModeEnabled, onLiteModeChange, getCameraId, getSoundId, isCameraGesturesEnabled, isCameraViewEnabled, onCameraGesturesEnabledChange, onCameraViewEnabledChange } from '../ui-prefs.ts';
import { requestUsageReport } from '../usage/usage-store.ts';
import type { ViewRefreshReason } from '../view-registry-core.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { BROWSER_CAMERA } from '#shared/settings/browser-sections.ts';
import { SETTINGS_MOVED_SETTINGS, SETTINGS_REGISTRY, SETTINGS_SECTION_ALIASES } from '#shared/settings/registry.ts';
import type { SettingsSearchResult } from '#shared/settings/registry-core.ts';
import { parseSettingsHash, scoreSettingsSearch } from '#shared/settings/registry-core.ts';
import { closeSettingsAccountMenu } from './SettingsAccountMenu.tsx';
import { checkUpdatesIfStale, isAwaitingUpdateStatusForAutoCheck, notifyPhoneSettingsScreenChanged, onSettingsUiEvent, setPhoneSettingsScreenProbe, takePendingSettingsActivation } from './settings-panel-bridge.ts';
import type { SettingsUiEvent } from './settings-panel-bridge.ts';
import {
  clearPhoneSectionTransition,
  decideNavigationKeydown,
  isAlertSoundPage,
  searchResultsDisplayOf,
  selectSectionTransition,
  setAdvancedExpandedTransition,
  setAnimalGalleryExpandedTransition,
  setFileOnlyOpenTransition,
  setSearchQueryTransition,
} from './settings-panel-core.ts';
import type { SettingsPanelState } from './settings-panel-core.ts';
import {
  HOOKS_PAGE_ID,
  availableSettingsSections,
  currentPanelState,
  hydrate,
  isSectionOnSelectedPage,
  notifyPanelChanged,
  rebuildSettingsViewMap,
  refreshReadout,
  refreshRow,
  refreshSettingsStatus,
  refreshVisibleRows,
  replaceSettingsHash,
  selectedPage,
  selectedPageSettings,
  setPanelState,
  setSettingsPayload,
  settingById,
  settingsPayload,
  storedValue,
  storedValues,
  viewMap,
} from './settings-panel-state.ts';
import { gatesOnPath, isSettingShown, phoneSettingsScreenOf } from './settings-view-core.ts';

type SectionSearchResult = SettingsSearchResult & { section: SettingsSection };

const APPEARANCE_PAGE_ID = 'browser-appearance';
const CONTENT_SELECTOR = '.settings-view-content';
const NAVIGATION_ITEM_SELECTOR = '.settings-view-nav [data-settings-section]';

let settingsViewVisibilityObserver: IntersectionObserver | null = null;

function currentPhoneSettingsScreen(): string {
  const state = currentPanelState();
  return phoneSettingsScreenOf(viewMap, state.phoneSectionId, state.searchQuery);
}

function commitPanelState(nextState: SettingsPanelState) {
  const previousScreen = currentPhoneSettingsScreen();
  setPanelState(nextState);
  closeSettingsAccountMenu();
  if (currentPhoneSettingsScreen() === previousScreen) return;
  flush();
  notifyPhoneSettingsScreenChanged();
}

function contentElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>(CONTENT_SELECTOR);
}

function visibleSettingsOf(settings: readonly SettingsSetting[]): SettingsSetting[] {
  return settings.filter((entry) => isSettingShown(entry, storedValues, settingsPayload));
}

function rerenderContent() {
  notifyPanelChanged(currentPanelState().searchQuery ? 'search' : 'page');
  flush();
}

function focusControl(row: HTMLElement) {
  const control = row.querySelector<HTMLElement>('.settings-view-setting-control') ?? row;
  const target = control.querySelector<HTMLElement>('[data-restores-focus="true"]:not([disabled])')
    ?? control.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
    ?? control.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])')
    ?? (control === row ? row : null);
  target?.focus();
}

function rerenderKeepingRowFocus() {
  const activeSettingId = document.activeElement?.closest<HTMLElement>('[data-setting-id]')?.dataset.settingId ?? null;
  rerenderContent();
  if (!activeSettingId) return;
  const row = contentElement()?.querySelector<HTMLElement>(`[data-setting-id="${CSS.escape(activeSettingId)}"]`);
  if (row) focusControl(row);
}

function flashSetting(settingId: string) {
  requestAnimationFrame(() => {
    const heading = document.getElementById(settingId);
    if (heading?.closest('.settings-view-advanced')) {
      commitPanelState(setAdvancedExpandedTransition(currentPanelState(), true));
      flush();
    }
    const row = heading?.closest('.settings-view-setting');
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('settings-view-setting-flash');
    requestAnimationFrame(() => row.classList.add('settings-view-setting-flash'));
  });
}

function groupElement(groupId: string): HTMLElement | null {
  return contentElement()?.querySelector<HTMLElement>(`[data-settings-group="${CSS.escape(groupId)}"]`) ?? null;
}

function scrollToGroup(groupId: string) {
  requestAnimationFrame(() => groupElement(groupId)?.scrollIntoView({ block: 'start' }));
}

function reloadCustomSounds() {
  void loadCustomSounds().then(refreshSoundOptions);
}

function applySoundOptions() {
  rebuildSettingsViewMap();
  storedValues['pref:soundId'] = resolveSoundId(getSoundId());
}

function refreshSoundOptions() {
  if (applyRedrawingChangedSearch(applySoundOptions)) return;
  applySoundOptions();
  const setting = settingById('alert-sound');
  if (setting && isAlertSoundPage(selectedPage())) refreshRow(setting);
}

function applyCameraOptions() {
  rebuildSettingsViewMap();
  storedValues['pref:cameraId'] = listedCameraId(getCameraId());
}

function refreshCameraOptions() {
  if (applyRedrawingChangedSearch(applyCameraOptions)) return;
  applyCameraOptions();
  const setting = settingById('camera');
  if (setting) refreshRow(setting);
}

function reloadShownOptions() {
  reloadCustomSounds();
  void loadCameras();
}

export function selectSection(
  sectionId: string,
  { focusContent = false, settingId = null, updateHash = true, openPhoneSection = true }: { focusContent?: boolean; settingId?: string | null; updateHash?: boolean; openPhoneSection?: boolean } = {},
) {
  const transition = selectSectionTransition(currentPanelState(), viewMap, sectionId, { updateHash, openPhoneSection, isPhone: isPhoneLayout() });
  commitPanelState(transition.state);
  notifyPanelChanged('page');
  flush();
  const content = contentElement();
  if (transition.isPageChange && content) content.scrollTop = 0;
  if (isAlertSoundPage(transition.page)) reloadCustomSounds();
  if (transition.page.id === BROWSER_CAMERA.id) void loadCameras();
  if (isSectionOnSelectedPage(UPDATES_SECTION_ID)) checkUpdatesIfStale(settingsPayload.checkForUpdates);
  if (openPhoneSection) requestShownUsageReport();
  if (updateHash) replaceSettingsHash(transition.groupId ?? transition.page.id, settingId);
  if (settingId) flashSetting(settingId);
  if (transition.groupId && !settingId) scrollToGroup(transition.groupId);
  if (focusContent) content?.querySelector<HTMLElement>('h1')?.focus();
}

function setSearchQuery(query: string, { updateHash = true } = {}) {
  const nextState = setSearchQueryTransition(currentPanelState(), query);
  const { searchQuery } = nextState;
  if (updateHash) history.replaceState(history.state, '', settingsSearchHash(searchQuery));
  commitPanelState(nextState);
  if (searchQuery) {
    rerenderContent();
    return;
  }
  selectSection(selectedPage().id, { updateHash: false, openPhoneSection: false });
}

function hasSection(searchResult: SettingsSearchResult): searchResult is SectionSearchResult {
  return searchResult.section !== null;
}

export function searchResultsOf(query: string): SettingsSearchResult[] {
  const visibleSections = availableSettingsSections().map((section) => ({ ...section, settings: visibleSettingsOf(section.settings) }));
  return scoreSettingsSearch(visibleSections, query, SETTINGS_REGISTRY.fileOnly);
}

export function chooseSearchResult(searchResult: SettingsSearchResult) {
  if (!hasSection(searchResult)) return;
  commitPanelState(setSearchQueryTransition(currentPanelState(), ''));
  selectSection(searchResult.section.id, { settingId: searchResult.setting.id });
}

export function changeSearchQuery(query: string) {
  setSearchQuery(query);
}

export function setAdvancedExpanded(isExpanded: boolean) {
  commitPanelState(setAdvancedExpandedTransition(currentPanelState(), isExpanded));
}

export function setAnimalGalleryExpanded(isExpanded: boolean) {
  commitPanelState(setAnimalGalleryExpandedTransition(currentPanelState(), isExpanded));
}

export function setFileOnlyOpen(pageId: string, isOpen: boolean) {
  commitPanelState(setFileOnlyOpenTransition(currentPanelState(), pageId, isOpen));
}

export function handleNavigationKeydown(event: KeyboardEvent, isSearchTarget: boolean, searchInput: HTMLInputElement) {
  const navigationItems = [...document.querySelectorAll<HTMLElement>(NAVIGATION_ITEM_SELECTOR)];
  const activeElement = document.activeElement;
  const currentIndex = activeElement instanceof HTMLElement ? navigationItems.indexOf(activeElement) : -1;
  const { searchQuery } = currentPanelState();
  const decision = decideNavigationKeydown(event.key, isSearchTarget, searchQuery, currentIndex, navigationItems.length, event.isComposing);
  switch (decision.kind) {
    case 'ignore':
      return;
    case 'choose-first-search': {
      const firstResult = searchResultsOf(searchQuery).find(hasSection);
      if (!firstResult) return;
      event.preventDefault();
      chooseSearchResult(firstResult);
      return;
    }
    case 'clear-search':
      event.preventDefault();
      setSearchQuery('');
      searchInput.focus();
      return;
    case 'move-nav':
      event.preventDefault();
      navigationItems[decision.nextIndex]?.focus();
  }
}

function returnToList() {
  const previousPageId = selectedPage().id;
  setSearchQuery('');
  document.querySelector<HTMLElement>(`.settings-view-nav [data-settings-section="${CSS.escape(previousPageId)}"]`)?.focus();
}

function activateSection(sectionId: string | null, settingId: string | null, hashAtRequest: string) {
  const search = parseSettingsSearchHash(sectionId ?? hashAtRequest);
  if (search) {
    setSearchQuery(search.query);
    return;
  }
  setSearchQuery('', { updateHash: false });
  if (isPhoneLayout() && !sectionId) {
    history.replaceState(history.state, '', settingsSearchHash(''));
    return;
  }
  selectSection(sectionId || selectedPage().id, { settingId });
}

function activatePendingSection() {
  const activation = takePendingSettingsActivation();
  if (!activation) return;
  if (activation.isLink) {
    const target = parseSettingsHash(activation.hashAtRequest, viewMap, SETTINGS_SECTION_ALIASES, SETTINGS_MOVED_SETTINGS);
    activateSection(target?.sectionId ?? null, target?.settingId ?? null, activation.hashAtRequest);
    return;
  }
  activateSection(activation.sectionId, activation.settingId, activation.hashAtRequest);
}

function shownSettingIds(): string[] {
  return visibleSettingsOf(selectedPageSettings()).map((setting) => setting.id);
}

function isSameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function searchRowsTextOf(query: string): string {
  const rows = searchResultsDisplayOf(viewMap, searchResultsOf(query), settingsPayload);
  return JSON.stringify(rows, (key, value) => (key === 'searchResult' ? undefined : value));
}

function applyRedrawingChangedSearch(applyChange: () => void): boolean {
  const { searchQuery } = currentPanelState();
  if (!searchQuery) return false;
  const previousSearchRows = searchRowsTextOf(searchQuery);
  applyChange();
  if (searchRowsTextOf(searchQuery) !== previousSearchRows) rerenderKeepingRowFocus();
  return true;
}

function applyBroadcastPayload() {
  setSettingsPayload(settingsPayloadSnapshot());
  hydrate(settingsPayload);
}

function showBroadcastSettings() {
  if (applyRedrawingChangedSearch(applyBroadcastPayload)) return;
  const previousIds = shownSettingIds();
  applyBroadcastPayload();
  if (!isSameStringList(previousIds, shownSettingIds())) {
    rerenderKeepingRowFocus();
    return;
  }
  refreshVisibleRows();
}

function applySettingsUiEvent(change: SettingsUiEvent) {
  switch (change.kind) {
    case 'status':
      refreshSettingsStatus();
      return;
    case 'update': {
      const isUpdatesPage = isSectionOnSelectedPage(UPDATES_SECTION_ID);
      const updateActions = settingById('update-actions');
      if (isUpdatesPage && updateActions) refreshReadout(updateActions);
      if (change.frame === 'status' && isAwaitingUpdateStatusForAutoCheck() && isUpdatesPage) checkUpdatesIfStale(settingsPayload.checkForUpdates);
      return;
    }
    case 'activate':
      activatePendingSection();
      return;
    case 'return-to-list':
      returnToList();
  }
}

function syncToggleValue(settingId: string, isEnabled: boolean) {
  const setting = settingById(settingId);
  if (!setting || storedValues[setting.path] === isEnabled) return;
  const applyValue = () => { storedValues[setting.path] = isEnabled; };
  if (applyRedrawingChangedSearch(applyValue)) return;
  applyValue();
  refreshRowOrPage(setting);
}

function refreshFlyingAnimalsAvailability() {
  if (selectedPage().id !== APPEARANCE_PAGE_ID) return;
  rerenderContent();
}

export function refreshRowOrPage(setting: SettingsSetting, options?: { force?: boolean }) {
  if (gatesOnPath(selectedPageSettings(), setting.path)) {
    rerenderKeepingRowFocus();
    return;
  }
  refreshRow(setting, options);
}

export function startSettingsPanel() {
  onLiteModeChange(() => syncToggleValue('lite-mode', isLiteModeEnabled()));
  onSoundEnabledChange((isEnabled) => syncToggleValue('alert-sounds-enabled', isEnabled));
  onCameraGesturesEnabledChange(() => syncToggleValue('camera-gestures', isCameraGesturesEnabled()));
  onCameraViewEnabledChange(() => syncToggleValue('camera-view', isCameraViewEnabled()));
  onCamerasChange(refreshCameraOptions);
  setSettingsPayload(settingsPayloadSnapshot());
  hydrate(settingsPayload);
  setPhoneSettingsScreenProbe(currentPhoneSettingsScreen);
  onSettingsPayloadChanged(showBroadcastSettings);
  onSettingsUiEvent(applySettingsUiEvent);
  window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', refreshFlyingAnimalsAvailability);
  onLayoutChange(() => {
    commitPanelState(clearPhoneSectionTransition(currentPanelState()));
    refreshFlyingAnimalsAvailability();
  });
  onAgentAccountsChanged(refreshSettingsStatus);
  refreshAgentAccounts();
}

export function showMountedSettingsPanel(root: HTMLElement) {
  selectSection(selectedPage().id, { updateHash: false, openPhoneSection: false });
  reloadShownOptions();
  settingsViewVisibilityObserver?.disconnect();
  settingsViewVisibilityObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      reloadShownOptions();
      return;
    }
    closeSettingsAccountMenu();
  });
  settingsViewVisibilityObserver.observe(root);
  activatePendingSection();
}

function requestShownUsageReport() {
  const usageSetting = settingById('usage-enabled');
  if (!usageSetting || storedValue(usageSetting) !== true) return;
  if (!selectedPageSettings().includes(usageSetting)) return;
  requestUsageReport();
}

export function refreshSettingsView(reason: ViewRefreshReason) {
  requestShownUsageReport();
  if (selectedPage().id === HOOKS_PAGE_ID) requestHooksReport({ force: reason !== 'shown' });
}
