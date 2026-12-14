import { resolveSoundId, soundOptions } from '../alert-sound.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { SETTINGS_REGISTRY } from '#shared/settings/registry.ts';
import { MACHINE_GITHUB } from '#shared/settings/machine-sections.ts';
import { hydrateFromSettings, pageSectionOf } from './settings-view-core.ts';
import { createInitialSettingsPanelState } from './settings-panel-core.ts';
import type { SettingsPanelState } from './settings-panel-core.ts';
import type { SettingsPayload, SettingsValues } from './settings-view-core.ts';
import { settingsHash } from '../settings-link.ts';
import { getThemeList } from '../theme.ts';
import { isFlyingAnimalsEnabled, isInterfaceSoundsEnabled, getSoundId, getThemeId, isNotificationsEnabled, isPushEnabled, isPhoneArrowPad, isSoundEnabled, getNextAttentionKeyCode, getReviewsTurnLimit, isCameraGesturesEnabled } from '../ui-prefs.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';

type SaveTone = 'saving' | 'saved' | 'error';

interface SaveStatus {
  tone: SaveTone;
  text: string;
}

const WEBSITE_ORIGIN = 'https://glimmervoid.dev';
const FEATURES_PAGE_ID = 'lanes-features';

const FEATURES_SECTION: SettingsSection = Object.freeze({
  id: FEATURES_PAGE_ID,
  level: 'lanes',
  title: 'Features',
  description: 'Optional tabs, each hidden until its own toggle is on.',
  settings: [],
});

const PACKS_PAGE_ID = 'machine-packs';

const PACKS_SECTION: SettingsSection = Object.freeze({
  id: PACKS_PAGE_ID,
  level: 'machine',
  title: 'Packs',
  description: 'Packs other people share, each waiting for your approval before anything in it runs.',
  settings: [],
});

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
const STATUS_KEY_PAGE_ID = 'browser-status-key';

const STATUS_KEY_SECTION: SettingsSection = Object.freeze({
  id: STATUS_KEY_PAGE_ID,
  level: 'browser',
  title: 'Status key',
  description: 'What each session status and pull request icon means.',
  settings: [],
});

const ABOUT_PAGE_ID = 'browser-about';

const ABOUT_SECTION: SettingsSection = Object.freeze({
  id: ABOUT_PAGE_ID,
  level: 'browser',
  title: 'About',
  description: 'The running build and where the project lives.',
  settings: [],
});

const OPTION_CATALOGS: Readonly<Record<string, () => { id: string; label: string }[]>> = Object.freeze({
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
  const statusKeyIndex = sections.findIndex((section) => section.id === SHORTCUTS_PAGE_ID) + 1;
  const withStatusKey = [...sections.slice(0, statusKeyIndex), STATUS_KEY_SECTION, ...sections.slice(statusKeyIndex)];
  const firstLaneIndex = withStatusKey.findIndex((section) => section.level === 'lanes');
  return Object.freeze([...withStatusKey.slice(0, firstLaneIndex), PACKS_SECTION, HOOKS_SECTION, FEATURES_SECTION, ...withStatusKey.slice(firstLaneIndex), ABOUT_SECTION]);
}

const saveStatusById = new Map<string, SaveStatus>();
const pendingSaveById = new Map<string, unknown>();
const fieldErrorById = new Map<string, string>();

function browserPreferences() {
  return {
    themeId: getThemeId(),
    flyingAnimalsEnabled: isFlyingAnimalsEnabled(),
    soundEnabled: isSoundEnabled(),
    interfaceSoundsEnabled: isInterfaceSoundsEnabled(),
    soundId: resolveSoundId(getSoundId()),
    notificationsEnabled: isNotificationsEnabled(),
    pushEnabled: isPushEnabled(),
    phoneArrowPad: isPhoneArrowPad(),
    reviewsTurnLimit: getReviewsTurnLimit(),
    nextAttentionKeyCode: getNextAttentionKeyCode(),
    cameraGesturesEnabled: isCameraGesturesEnabled(),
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
  return pageSectionOf(viewMap, panelState.selectedPageId) ?? viewMap[0];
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
  for (const setting of selectedPage().settings) {
    if (setting.control !== 'readonly' && !dirtyDraftSettingIds.has(setting.id)) fieldErrorById.delete(setting.id);
  }
  notifySettingsStateChanged({ kind: 'all-rows' });
}

export { ABOUT_PAGE_ID, FEATURES_PAGE_ID, GITHUB_PAGE_ID, HOOKS_PAGE_ID, PACKS_PAGE_ID, VAULT_PAGE_ID, SHORTCUTS_PAGE_ID, STATUS_KEY_PAGE_ID, availableSettingsSections, currentPanelState, fieldErrorById, notifyPanelChanged, onPanelChanged, onSettingsStateChanged, refreshReadout, refreshRow, refreshRowFoot, refreshSettingsStatus, refreshShortcutGroups, refreshVisibleRows, setDraftDirty, hydrate, selectedPage, settingsPayload, storedValues, viewMap, setPanelState, setSettingsPayload, pendingSaveById, rebuildSettingsViewMap, replaceSettingsHash, saveStatusById, sectionOfSetting, settingById, storedValue, websiteUrl };
export type { SaveStatus };
