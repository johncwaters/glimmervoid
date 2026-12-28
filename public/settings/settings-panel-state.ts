import { resolveSoundId, soundOptions } from '../alert-sound.ts';
import { cameraOptions, listedCameraId } from '../gestures/camera-list.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { SETTINGS_REGISTRY } from '#shared/settings/registry.ts';
import { MACHINE_GITHUB, MACHINE_SERVER } from '#shared/settings/machine-sections.ts';
import { hydrateFromSettings, pageOfSection, pageSectionsOf } from './settings-view-core.ts';
import { createInitialSettingsPanelState } from './settings-panel-core.ts';
import type { SettingsPanelState } from './settings-panel-core.ts';
import type { SettingsPayload, SettingsValues } from './settings-view-core.ts';
import { settingsHash } from '../settings-link.ts';
import { getThemeList } from '../theme.ts';
import { isCameraViewEnabled, getFlyingAnimalsPreference, isLiteModeEnabled, isInterfaceSoundsEnabled, isNoxCompanionEnabled, getSoundId, getThemeId, isNotificationsEnabled, isPushEnabled, isPhoneArrowPad, isSoundEnabled, getNextAttentionKeyCode, isCameraGesturesEnabled, getCameraId } from '../ui-prefs.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';

type SaveTone = 'saving' | 'saved' | 'error';

interface SaveStatus {
  tone: SaveTone;
  text: string;
}

const WEBSITE_ORIGIN = 'https://glimmervoid.dev';

const VAULT_PAGE_ID = 'machine-vault';

const GITHUB_PAGE_ID = MACHINE_GITHUB.id;

const HOOKS_PAGE_ID = 'machine-hooks';

const HOOKS_SECTION: SettingsSection = Object.freeze({
  id: HOOKS_PAGE_ID,
  level: 'machine',
  title: 'Hooks',
  description: 'The hooks Glimmervoid installs in each agent, and your own hooks that run on agent events.',
  settings: [],
});

const SHORTCUTS_PAGE_ID = 'browser-shortcuts';

const ABOUT_PAGE_ID = 'browser-about';

const ABOUT_SECTION: SettingsSection = Object.freeze({
  id: ABOUT_PAGE_ID,
  level: 'machine',
  parent: MACHINE_SERVER.id,
  title: 'About',
  description: 'The running build and where the project lives.',
  settings: [],
});

const OPTION_CATALOGS: Readonly<Record<string, () => { id: string; label: string }[]>> = Object.freeze({
  cameras: cameraOptions,
  sounds: () => soundOptions(),
  themes: getThemeList,
});

function resolveSettingOptions(setting: SettingsSetting): SettingsSetting {
  if (!setting.optionsFrom) return setting;
  const catalog = OPTION_CATALOGS[setting.optionsFrom]?.() ?? [];
  return {
    ...setting,
    options: catalog.map((option) => ({ value: option.id, label: option.label })),
  };
}

function availableSettingsSections(): readonly SettingsSection[] {
  return SETTINGS_REGISTRY.sections;
}

function buildSettingsViewMap(): readonly SettingsSection[] {
  const sections = availableSettingsSections().map((section) => ({
    ...section,
    settings: section.settings.map(resolveSettingOptions),
  }));
  return Object.freeze([...sections, HOOKS_SECTION, ABOUT_SECTION]);
}

const saveStatusById = new Map<string, SaveStatus>();
const pendingSaveById = new Map<string, unknown>();
const fieldErrorById = new Map<string, string>();

function browserPreferences() {
  return {
    themeId: getThemeId(),
    liteModeEnabled: isLiteModeEnabled(),
    flyingAnimalsEnabled: getFlyingAnimalsPreference(),
    noxCompanionEnabled: isNoxCompanionEnabled(),
    soundEnabled: isSoundEnabled(),
    interfaceSoundsEnabled: isInterfaceSoundsEnabled(),
    soundId: resolveSoundId(getSoundId()),
    notificationsEnabled: isNotificationsEnabled(),
    pushEnabled: isPushEnabled(),
    phoneArrowPad: isPhoneArrowPad(),
    nextAttentionKeyCode: getNextAttentionKeyCode(),
    cameraGesturesEnabled: isCameraGesturesEnabled(),
    cameraViewEnabled: isCameraViewEnabled(),
    cameraId: listedCameraId(getCameraId()),
  };
}

function hydrate(payload: SettingsPayload) {
  storedValues = hydrateFromSettings(viewMap, { ...payload, prefs: browserPreferences() });
}

function storedValue(setting: SettingsSetting): unknown {
  if (pendingSaveById.has(setting.id)) return pendingSaveById.get(setting.id);
  return storedValues[setting.path];
}

function sectionOfSetting(setting: SettingsSetting): SettingsSection {
  return viewMap.find((section) => section.settings.some((entry) => entry.id === setting.id)) ?? selectedPage();
}

function replaceSettingsHash(sectionId: string, settingId: string | null = null) {
  history.replaceState(history.state, '', settingsHash(sectionId, settingId));
}

function websiteUrl(pathname: string): string {
  const url = new URL(pathname, WEBSITE_ORIGIN);
  const { telemetryInstallId } = settingsPayload;
  if (typeof telemetryInstallId === 'string' && telemetryInstallId) url.searchParams.set('gv', telemetryInstallId);
  return url.href;
}

function settingById(settingId: string): SettingsSetting | null {
  return viewMap.flatMap((section) => section.settings).find((setting) => setting.id === settingId) ?? null;
}

function rebuildSettingsViewMap() {
  viewMap = buildSettingsViewMap();
}

type PanelChange = 'state' | 'page' | 'search' | 'shortcuts';

let viewMap = buildSettingsViewMap();
let panelState: SettingsPanelState = createInitialSettingsPanelState(viewMap[0].id);
let settingsPayload: SettingsPayload = settingsPayloadSnapshot();
let storedValues: SettingsValues = {};
const panelListeners = new Set<(change: PanelChange) => void>();

function selectedPage(): SettingsSection {
  return pageOfSection(viewMap, panelState.selectedPageId) ?? viewMap[0];
}

function selectedPageSettings(): SettingsSetting[] {
  return pageSectionsOf(viewMap, selectedPage()).flatMap((section) => section.settings);
}

function isSectionOnSelectedPage(sectionId: string): boolean {
  return pageSectionsOf(viewMap, selectedPage()).some((section) => section.id === sectionId);
}

function currentPanelState(): SettingsPanelState {
  return panelState;
}

function onPanelChanged(listener: (change: PanelChange) => void): () => void {
  panelListeners.add(listener);
  return () => { panelListeners.delete(listener); };
}

function notifyPanelChanged(change: PanelChange) {
  for (const listener of [...panelListeners]) listener(change);
}

function setPanelState(nextState: SettingsPanelState) {
  if (nextState === panelState) return;
  panelState = nextState;
  notifyPanelChanged('state');
}

function refreshShortcutGroups() {
  notifyPanelChanged('shortcuts');
}

function setSettingsPayload(payload: SettingsPayload) {
  settingsPayload = payload;
}

type SettingsStateChange =
  | { kind: 'row'; settingId: string; isForced: boolean }
  | { kind: 'foot'; settingId: string }
  | { kind: 'readout'; settingId: string }
  | { kind: 'status' }
  | { kind: 'all-rows' };

const settingsStateListeners = new Set<(change: SettingsStateChange) => void>();
const dirtyDraftSettingIds = new Set<string>();

function onSettingsStateChanged(listener: (change: SettingsStateChange) => void): () => void {
  settingsStateListeners.add(listener);
  return () => { settingsStateListeners.delete(listener); };
}

function notifySettingsStateChanged(change: SettingsStateChange) {
  for (const listener of settingsStateListeners) listener(change);
}

function setDraftDirty(settingId: string, isDirty: boolean) {
  if (isDirty) dirtyDraftSettingIds.add(settingId);
  if (!isDirty) dirtyDraftSettingIds.delete(settingId);
}

function refreshRow(setting: SettingsSetting, { force = false }: { force?: boolean } = {}) {
  if (force || !dirtyDraftSettingIds.has(setting.id)) fieldErrorById.delete(setting.id);
  if (force) dirtyDraftSettingIds.delete(setting.id);
  notifySettingsStateChanged({ kind: 'row', settingId: setting.id, isForced: force });
}

function refreshRowFoot(setting: SettingsSetting) {
  notifySettingsStateChanged({ kind: 'foot', settingId: setting.id });
}

function refreshReadout(setting: SettingsSetting) {
  notifySettingsStateChanged({ kind: 'readout', settingId: setting.id });
}

function refreshSettingsStatus() {
  notifySettingsStateChanged({ kind: 'status' });
}

function refreshVisibleRows() {
  for (const setting of selectedPageSettings()) {
    if (setting.control !== 'readonly' && !dirtyDraftSettingIds.has(setting.id)) fieldErrorById.delete(setting.id);
  }
  notifySettingsStateChanged({ kind: 'all-rows' });
}

export { ABOUT_PAGE_ID, GITHUB_PAGE_ID, HOOKS_PAGE_ID, VAULT_PAGE_ID, SHORTCUTS_PAGE_ID, availableSettingsSections, currentPanelState, fieldErrorById, notifyPanelChanged, onPanelChanged, onSettingsStateChanged, refreshReadout, refreshRow, refreshRowFoot, refreshSettingsStatus, refreshShortcutGroups, refreshVisibleRows, setDraftDirty, hydrate, isSectionOnSelectedPage, selectedPage, selectedPageSettings, settingsPayload, storedValues, viewMap, setPanelState, setSettingsPayload, pendingSaveById, rebuildSettingsViewMap, replaceSettingsHash, saveStatusById, sectionOfSetting, settingById, storedValue, websiteUrl };
export type { SaveStatus };
