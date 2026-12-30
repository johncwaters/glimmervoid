import { normalizeExcludedSprites, normalizeFlyingAnimalsOptions } from './flying-animals-core.ts';
import { DEFAULT_SOUND_ID } from './alert-sound-core.ts';
import type { FocusLayout } from '#shared/contracts/focus-layout.ts';
import { getJSON, getSessionString, localStorageBackend, removeSessionKeysWithPrefix, setJSON, setSessionString } from './local-store.ts';
import { claimKey, claimNotification, isNotificationClaimed } from './notify-dedupe-core.ts';
import { parseFocusLayout, withDisplayGrownUnderMovedRight } from './focus-view/pane-layout-core.ts';
import type { SplitBoardBySession } from './focus-view/roster-groups-core.ts';
import { parseSplitBoardBySession, parseSplitShellBySession } from './focus-view/roster-groups-core.ts';
import { DEFAULT_NEXT_ATTENTION_KEY_CODE, isNextAttentionKeyCode } from './shortcuts-core.ts';
import { HOME_SERVER } from './server-key-core.ts';
import type { ServerKey } from './server-key-core.ts';

export const UI_PREFS_STORAGE_KEY = 'glimmervoid-ui-prefs';

interface UiPrefs {
  soundEnabled: boolean;
  interfaceSoundsEnabled: boolean;
  soundId: string;
  themeId: string;
  themeColors: Record<string, string>;
  liteModeEnabled: boolean;
  flyingAnimalsEnabled: boolean;
  flyingAnimalsExcludedSprites: string[];
  noxCompanionEnabled: boolean;
  notificationsEnabled: boolean;
  pushEnabled: boolean;
  pushEndpoint: string | null;
  phoneArrowPad: boolean;
  nextAttentionKeyCode: string;
  cameraGesturesEnabled: boolean;
  cameraViewEnabled: boolean;
  cameraId: string;
  activeView: string;
  lastFocusedSessionId: string | null;
  railWidth: number | null;
  railCollapsed: boolean;
  boardInspectMoreOpen: boolean;
  railFoldedProjectKeys: string[];
  focusLayout: FocusLayout;
  traceHiddenKinds: string[];
  dismissedUpdate: string | null;
  telemetryNoticeDismissed: boolean;
  hasShownSessions: boolean;
  radarAttentionAck: string;
  usageAttentionAck: string;
}

const asBoolean = (fallback: boolean) => (value: unknown): boolean => (typeof value === 'boolean' ? value : fallback);
const asString = (fallback: string) => (value: unknown): string => (typeof value === 'string' ? value : fallback);
const asNullableString = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const asNullableNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const asCustomPropertyMap = (value: unknown): Record<string, string> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => entry[0].startsWith('--') && typeof entry[1] === 'string'));
};
const asStringList = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry !== ''))] : [];

const PREFS: { [Key in keyof UiPrefs]: (value: unknown) => UiPrefs[Key] } = {
  soundEnabled: asBoolean(true),
  interfaceSoundsEnabled: asBoolean(true),
  soundId: asString(DEFAULT_SOUND_ID),
  themeId: asString('glimmer'),
  themeColors: asCustomPropertyMap,
  liteModeEnabled: asBoolean(false),
  flyingAnimalsEnabled: asBoolean(false),
  flyingAnimalsExcludedSprites: normalizeExcludedSprites,
  noxCompanionEnabled: asBoolean(false),
  notificationsEnabled: asBoolean(true),
  pushEnabled: asBoolean(false),
  pushEndpoint: asNullableString,
  phoneArrowPad: asBoolean(false),
  nextAttentionKeyCode: (value: unknown): string => (isNextAttentionKeyCode(value) ? value : DEFAULT_NEXT_ATTENTION_KEY_CODE),
  cameraGesturesEnabled: asBoolean(false),
  cameraViewEnabled: asBoolean(false),
  cameraId: asString(''),
  activeView: (value: unknown): string => (typeof value === 'string' && value !== 'boards' && value !== 'prs' ? value : 'focus'),
  lastFocusedSessionId: asNullableString,
  railWidth: asNullableNumber,
  railCollapsed: asBoolean(false),
  boardInspectMoreOpen: asBoolean(false),
  railFoldedProjectKeys: asStringList,
  focusLayout: parseFocusLayout,
  traceHiddenKinds: asStringList,
  dismissedUpdate: asNullableString,
  telemetryNoticeDismissed: asBoolean(false),
  hasShownSessions: asBoolean(false),
  radarAttentionAck: asString(''),
  usageAttentionAck: asString(''),
};

function normalizeInto<Key extends keyof UiPrefs>(prefs: Partial<UiPrefs>, key: Key, raw: unknown) {
  prefs[key] = PREFS[key](raw);
}

function load(): UiPrefs {
  const stored = getJSON<Record<string, unknown>>(UI_PREFS_STORAGE_KEY, {});
  const prefs: Partial<UiPrefs> = {};
  for (const key of Object.keys(PREFS) as (keyof UiPrefs)[]) normalizeInto(prefs, key, stored?.[key]);
  if (stored?.interfaceSoundsEnabled === undefined) prefs.interfaceSoundsEnabled = prefs.soundEnabled;
  return prefs as UiPrefs;
}

function read<Key extends keyof UiPrefs>(key: Key): UiPrefs[Key] {
  return load()[key];
}

const SPLIT_KEYS_SAVED_BEFORE_SERVER_SETTINGS = ['splitBoardBySession', 'splitShellBySession'];

function storedSplitEntriesOf(stored: Record<string, unknown> | null) {
  if (!stored) return {};
  return Object.fromEntries(SPLIT_KEYS_SAVED_BEFORE_SERVER_SETTINGS.filter((key) => key in stored).map((key) => [key, stored[key]]));
}

function write<Key extends keyof UiPrefs>(key: Key, value: unknown) {
  const prefs = load();
  normalizeInto(prefs, key, value);
  setJSON(UI_PREFS_STORAGE_KEY, { ...storedSplitEntriesOf(getJSON<Record<string, unknown>>(UI_PREFS_STORAGE_KEY, {})), ...prefs });
}

export const isSoundEnabled = () => read('soundEnabled');
export const setSoundEnabled = (enabled: boolean) => write('soundEnabled', enabled);

export const isInterfaceSoundsEnabled = () => read('interfaceSoundsEnabled');
export const setInterfaceSoundsEnabled = (enabled: boolean) => write('interfaceSoundsEnabled', enabled);

export const getSoundId = () => read('soundId');
export const setSoundId = (id: string) => write('soundId', id);

export const isNotificationsEnabled = () => read('notificationsEnabled');
export const setNotificationsEnabled = (enabled: boolean) => write('notificationsEnabled', enabled);
export const isPushEnabled = () => read('pushEnabled');
export const setPushEnabled = (enabled: boolean) => write('pushEnabled', enabled);
export const getPushEndpoint = () => read('pushEndpoint');
export const setPushEndpoint = (endpoint: string | null) => write('pushEndpoint', endpoint);

export const isPhoneArrowPad = () => read('phoneArrowPad');
export const setPhoneArrowPad = (enabled: boolean) => write('phoneArrowPad', enabled);
export const getNextAttentionKeyCode = () => read('nextAttentionKeyCode');
export const setNextAttentionKeyCode = (keyCode: string) => write('nextAttentionKeyCode', keyCode);

const cameraGesturesListeners = new Set<() => void>();
export const isCameraGesturesEnabled = () => read('cameraGesturesEnabled');
export const setCameraGesturesEnabled = (enabled: boolean) => {
  write('cameraGesturesEnabled', enabled);
  for (const listener of cameraGesturesListeners) listener();
};
export const onCameraGesturesEnabledChange = (listener: () => void) => { cameraGesturesListeners.add(listener); };

const cameraViewListeners = new Set<() => void>();
export const isCameraViewEnabled = () => read('cameraViewEnabled');
export const setCameraViewEnabled = (enabled: boolean) => {
  write('cameraViewEnabled', enabled);
  for (const listener of cameraViewListeners) listener();
};
export const onCameraViewEnabledChange = (listener: () => void) => { cameraViewListeners.add(listener); };

const cameraIdListeners = new Set<() => void>();
export const getCameraId = () => read('cameraId');
export const setCameraId = (cameraId: string) => {
  write('cameraId', cameraId);
  for (const listener of cameraIdListeners) listener();
};
export const onCameraIdChange = (listener: () => void) => { cameraIdListeners.add(listener); };

const GLIMMER_MOVE_DONE_KEY = 'glimmervoid-theme-moved-to-glimmer';

export function getThemeId(): string {
  const themeId = read('themeId');
  if (getJSON(GLIMMER_MOVE_DONE_KEY, false)) return themeId;
  setJSON(GLIMMER_MOVE_DONE_KEY, true);
  if (themeId !== 'phyrexian') return themeId;
  write('themeId', 'glimmer');
  return 'glimmer';
}
export const setThemeId = (id: string) => write('themeId', id);
export const setThemeColors = (colors: Record<string, string>) => write('themeColors', colors);

const liteModeListeners = new Set<() => void>();
export const isLiteModeEnabled = () => read('liteModeEnabled');
export const setLiteModeEnabled = (isEnabled: boolean) => {
  write('liteModeEnabled', isEnabled);
  notifyLiteModeChange();
};
export function onLiteModeChange(listener: () => void) {
  let wasEnabled = isLiteModeEnabled();
  const refresh = () => {
    const isEnabled = isLiteModeEnabled();
    if (isEnabled === wasEnabled) return;
    wasEnabled = isEnabled;
    listener();
  };
  liteModeListeners.add(refresh);
  return () => { liteModeListeners.delete(refresh); };
}

export function notifyLiteModeChange() {
  for (const listener of liteModeListeners) listener();
}

export const getFlyingAnimalsPreference = () => read('flyingAnimalsEnabled');
export function isFlyingAnimalsEnabled() {
  const prefs = load();
  return prefs.flyingAnimalsEnabled && !prefs.liteModeEnabled;
}
export const setFlyingAnimalsEnabled = (enabled: boolean) => write('flyingAnimalsEnabled', enabled);

const noxCompanionListeners = new Set<() => void>();
export const isNoxCompanionEnabled = () => read('noxCompanionEnabled');
export const setNoxCompanionEnabled = (isEnabled: boolean) => {
  write('noxCompanionEnabled', isEnabled);
  for (const listener of noxCompanionListeners) listener();
};
export const onNoxCompanionEnabledChange = (listener: () => void) => { noxCompanionListeners.add(listener); };

export const getActiveView = () => read('activeView');
export const setActiveView = (view: string) => write('activeView', view);

export const getRailWidth = () => read('railWidth');
export const setRailWidth = (px: number | null) => write('railWidth', px);


export const isRailCollapsed = () => read('railCollapsed');
export const setRailCollapsed = (isCollapsed: boolean) => write('railCollapsed', isCollapsed);
export const isBoardInspectMoreOpen = () => read('boardInspectMoreOpen');
export const setBoardInspectMoreOpen = (isOpen: boolean) => write('boardInspectMoreOpen', isOpen);
export const getRailFoldedProjectKeys = () => read('railFoldedProjectKeys');
export const setRailFoldedProjectKeys = (projectKeys: readonly string[]) => write('railFoldedProjectKeys', [...projectKeys]);

const DISPLAY_MOVE_DONE_KEY = 'glimmervoid-display-pane-moved-right';

export function getFocusLayout(): FocusLayout {
  const layout = read('focusLayout');
  if (getJSON(DISPLAY_MOVE_DONE_KEY, false)) return layout;
  setJSON(DISPLAY_MOVE_DONE_KEY, true);
  const movedLayout = withDisplayGrownUnderMovedRight(layout);
  if (movedLayout === layout) return layout;
  write('focusLayout', movedLayout);
  return movedLayout;
}
export const setFocusLayout = (layout: FocusLayout) => write('focusLayout', layout);

export function splitsSavedInThisBrowser(): { boards: SplitBoardBySession; shells: SplitBoardBySession } {
  const stored = getJSON<Record<string, unknown>>(UI_PREFS_STORAGE_KEY, {});
  return { boards: parseSplitBoardBySession(stored?.splitBoardBySession), shells: parseSplitShellBySession(stored?.splitShellBySession) };
}

export function forgetSplitsSavedInThisBrowser() {
  if (Object.keys(storedSplitEntriesOf(getJSON<Record<string, unknown>>(UI_PREFS_STORAGE_KEY, {}))).length === 0) return;
  setJSON(UI_PREFS_STORAGE_KEY, load());
}

export const getTraceHiddenKinds = () => read('traceHiddenKinds');
export const setTraceHiddenKinds = (kinds: string[]) => write('traceHiddenKinds', kinds);

export const getDismissedUpdate = () => read('dismissedUpdate');
export const setDismissedUpdate = (key: string | null) => write('dismissedUpdate', key);

export const isTelemetryNoticeDismissed = () => read('telemetryNoticeDismissed');
export const setTelemetryNoticeDismissed = (dismissed: boolean) => write('telemetryNoticeDismissed', dismissed);
export const hasShownSessions = () => read('hasShownSessions');
export const setHasShownSessions = (hasShown: boolean) => write('hasShownSessions', hasShown);

export const getRadarAttentionAck = () => read('radarAttentionAck');
export const setRadarAttentionAck = (signature: string) => write('radarAttentionAck', signature);

export const getUsageAttentionAck = () => read('usageAttentionAck');
export const setUsageAttentionAck = (signature: string) => write('usageAttentionAck', signature);


export const getLastFocusedSessionId = () => read('lastFocusedSessionId');
export const setLastFocusedSessionId = (id: string | null) => write('lastFocusedSessionId', id);

export const setFlyingAnimalsExcludedSprites = (value: string[]) => write('flyingAnimalsExcludedSprites', value);

export const getFlyingAnimalsOptions = () => normalizeFlyingAnimalsOptions({ flyingAnimalsExcludedSprites: read('flyingAnimalsExcludedSprites') });

const TERMINAL_DRAFT_KEY_PREFIX = 'glimmervoid-terminal-draft:';

const terminalDraftKeyOf = (sessionId: string, server: ServerKey): string => (server === HOME_SERVER ? `${TERMINAL_DRAFT_KEY_PREFIX}${sessionId}` : `glimmervoid-machine-terminal-draft:${server}:${sessionId}`);

export const getTerminalDraft = (sessionId: string, server: ServerKey): string => (sessionId ? getSessionString(terminalDraftKeyOf(sessionId, server)) : '');
export const setTerminalDraft = (sessionId: string, server: ServerKey, text: string): void => {
  if (!sessionId) return;
  setSessionString(terminalDraftKeyOf(sessionId, server), text);
};
export const pruneHomeTerminalDrafts = (liveSessionIds: ReadonlySet<string>): void => {
  removeSessionKeysWithPrefix(TERMINAL_DRAFT_KEY_PREFIX, (key) => liveSessionIds.has(key.slice(TERMINAL_DRAFT_KEY_PREFIX.length)));
};

const PAGE_LIFE_KEY = 'glimmervoid-page-life';
export const getPageLife = (): string => getSessionString(PAGE_LIFE_KEY);
export const setPageLife = (record: string): void => setSessionString(PAGE_LIFE_KEY, record);

const UNSENT_LOST_PAGES_KEY = 'glimmervoid-unsent-lost-pages';
export const getUnsentLostPages = (): string[] => getSessionString(UNSENT_LOST_PAGES_KEY).split('\n').filter((line) => line !== '');
export const setUnsentLostPages = (lines: readonly string[]): void => setSessionString(UNSENT_LOST_PAGES_KEY, lines.join('\n'));

const STAR_REQUEST_CLAIM_KEY = claimKey('star-hint', 'card');
export const isStarRequestClaimed = (now: number) => isNotificationClaimed(localStorageBackend, STAR_REQUEST_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
export const claimStarRequest = (now: number) => claimNotification(localStorageBackend, STAR_REQUEST_CLAIM_KEY, now, Number.POSITIVE_INFINITY);

const PUSH_TIP_CLAIM_KEY = claimKey('push-tip', 'phone');
export const isPushTipClaimed = (now: number) => isNotificationClaimed(localStorageBackend, PUSH_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
export const claimPushTip = (now: number) => claimNotification(localStorageBackend, PUSH_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);

const NOTIFY_PERMISSION_TIP_CLAIM_KEY = claimKey('notify-permission-tip', 'desktop');
export const isNotifyPermissionTipClaimed = (now: number) => isNotificationClaimed(localStorageBackend, NOTIFY_PERMISSION_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
export const claimNotifyPermissionTip = (now: number) => claimNotification(localStorageBackend, NOTIFY_PERMISSION_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
