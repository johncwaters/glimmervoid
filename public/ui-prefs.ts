import { normalizeExcludedSprites, normalizeFlyingAnimalsOptions } from './flying-animals-core.ts';
import { DEFAULT_SOUND_ID } from './alert-sound-core.ts';
import type { FocusLayout } from '#shared/contracts/focus-layout.ts';
import { REVIEWS_TURN_LIMIT_DEFAULT, REVIEWS_TURN_LIMIT_RANGE } from '#shared/settings-ranges.ts';
import { getJSON, getSessionString, localStorageBackend, removeSessionKeysWithPrefix, setJSON, setSessionString } from './local-store.ts';
import { claimKey, claimNotification, isNotificationClaimed } from './notify-dedupe-core.ts';
import { parseFocusLayout, withDisplayGrownUnderMovedRight } from './focus-view/pane-layout-core.ts';
import type { SplitBoardBySession } from './focus-view/roster-groups-core.ts';
import { parseSplitBoardBySession, parseSplitShellBySession } from './focus-view/roster-groups-core.ts';
import { DEFAULT_NEXT_ATTENTION_KEY_CODE, isNextAttentionKeyCode } from './shortcuts-core.ts';

const STORAGE_KEY = 'glimmervoid-ui-prefs';

export type ReviewsLayout = 'board' | 'list';

interface UiPrefs {
  soundEnabled: boolean;
  interfaceSoundsEnabled: boolean;
  soundId: string;
  themeId: string;
  themeColors: Record<string, string>;
  flyingAnimalsEnabled: boolean;
  flyingAnimalsExcludedSprites: string[];
  notificationsEnabled: boolean;
  pushEnabled: boolean;
  pushEndpoint: string | null;
  phoneArrowPad: boolean;
  nextAttentionKeyCode: string;
  cameraGesturesEnabled: boolean;
  cameraViewEnabled: boolean;
  activeView: string;
  lastFocusedSessionId: string | null;
  railWidth: number | null;
  railCollapsed: boolean;
  boardInspectMoreOpen: boolean;
  railFoldedProjectKeys: string[];
  focusLayout: FocusLayout;
  prsQueueWidth: number | null;
  reviewsLayout: ReviewsLayout;
  reviewsBoardDetailWidth: number | null;
  reviewsTurnLimit: number;
  reviewsPulledKeys: string[];
  reviewsCardOrder: string[];
  reviewsMovedToWaiting: string[];
  traceHiddenKinds: string[];
  dismissedUpdate: string | null;
  telemetryNoticeDismissed: boolean;
  hasShownSessions: boolean;
  radarAttentionAck: string;
  prsAttentionAck: string;
  prsUnseenRows: string;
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

function normalizeReviewsTurnLimit(value: unknown): number {
  const isInRange = typeof value === 'number' && Number.isInteger(value) && value >= REVIEWS_TURN_LIMIT_RANGE.min && value <= REVIEWS_TURN_LIMIT_RANGE.max;
  return isInRange ? value : REVIEWS_TURN_LIMIT_DEFAULT;
}

const PREFS: { [Key in keyof UiPrefs]: (value: unknown) => UiPrefs[Key] } = {
  soundEnabled: asBoolean(true),
  interfaceSoundsEnabled: asBoolean(true),
  soundId: asString(DEFAULT_SOUND_ID),
  themeId: asString('glimmer'),
  themeColors: asCustomPropertyMap,
  flyingAnimalsEnabled: asBoolean(false),
  flyingAnimalsExcludedSprites: normalizeExcludedSprites,
  notificationsEnabled: asBoolean(true),
  pushEnabled: asBoolean(false),
  pushEndpoint: asNullableString,
  phoneArrowPad: asBoolean(false),
  nextAttentionKeyCode: (value: unknown): string => (isNextAttentionKeyCode(value) ? value : DEFAULT_NEXT_ATTENTION_KEY_CODE),
  cameraGesturesEnabled: asBoolean(false),
  cameraViewEnabled: asBoolean(false),
  activeView: (value: unknown): string => (typeof value === 'string' && value !== 'boards' ? value : 'focus'),
  lastFocusedSessionId: asNullableString,
  railWidth: asNullableNumber,
  railCollapsed: asBoolean(false),
  boardInspectMoreOpen: asBoolean(false),
  railFoldedProjectKeys: asStringList,
  focusLayout: parseFocusLayout,
  prsQueueWidth: asNullableNumber,
  reviewsLayout: (value: unknown): ReviewsLayout => (value === 'list' ? 'list' : 'board'),
  reviewsBoardDetailWidth: asNullableNumber,
  reviewsTurnLimit: normalizeReviewsTurnLimit,
  reviewsPulledKeys: asStringList,
  reviewsCardOrder: asStringList,
  reviewsMovedToWaiting: asStringList,
  traceHiddenKinds: asStringList,
  dismissedUpdate: asNullableString,
  telemetryNoticeDismissed: asBoolean(false),
  hasShownSessions: asBoolean(false),
  radarAttentionAck: asString(''),
  prsAttentionAck: asString(''),
  prsUnseenRows: asString(''),
  usageAttentionAck: asString(''),
};

function normalizeInto<Key extends keyof UiPrefs>(prefs: Partial<UiPrefs>, key: Key, raw: unknown) {
  prefs[key] = PREFS[key](raw);
}

function load(): UiPrefs {
  const stored = getJSON<Record<string, unknown>>(STORAGE_KEY, {});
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
  setJSON(STORAGE_KEY, { ...storedSplitEntriesOf(getJSON<Record<string, unknown>>(STORAGE_KEY, {})), ...prefs });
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

export const isFlyingAnimalsEnabled = () => read('flyingAnimalsEnabled');
export const setFlyingAnimalsEnabled = (enabled: boolean) => write('flyingAnimalsEnabled', enabled);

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
  const stored = getJSON<Record<string, unknown>>(STORAGE_KEY, {});
  return { boards: parseSplitBoardBySession(stored?.splitBoardBySession), shells: parseSplitShellBySession(stored?.splitShellBySession) };
}

export function forgetSplitsSavedInThisBrowser() {
  if (Object.keys(storedSplitEntriesOf(getJSON<Record<string, unknown>>(STORAGE_KEY, {}))).length === 0) return;
  setJSON(STORAGE_KEY, load());
}

export const getPrsQueueWidth = () => read('prsQueueWidth');
export const setPrsQueueWidth = (px: number | null) => write('prsQueueWidth', px);

export const getReviewsLayout = () => read('reviewsLayout');
export const setReviewsLayout = (layout: ReviewsLayout) => write('reviewsLayout', layout);

export const getReviewsTurnLimit = () => read('reviewsTurnLimit');
export const setReviewsTurnLimit = (limit: number) => write('reviewsTurnLimit', limit);

export const getReviewsPulledKeys = () => read('reviewsPulledKeys');
export const setReviewsPulledKeys = (queueKeys: string[]) => write('reviewsPulledKeys', queueKeys);
export const getReviewsCardOrder = () => read('reviewsCardOrder');
export const setReviewsCardOrder = (queueKeys: string[]) => write('reviewsCardOrder', queueKeys);
export const getReviewsMovedToWaiting = () => read('reviewsMovedToWaiting');
export const setReviewsMovedToWaiting = (activityEntries: string[]) => write('reviewsMovedToWaiting', activityEntries);

export const getReviewsBoardDetailWidth = () => read('reviewsBoardDetailWidth');
export const setReviewsBoardDetailWidth = (px: number | null) => write('reviewsBoardDetailWidth', px);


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

export const getPrsAttentionAck = () => read('prsAttentionAck');
export const setPrsAttentionAck = (signature: string) => write('prsAttentionAck', signature);

export const getPrsUnseenRows = () => read('prsUnseenRows');
export const setPrsUnseenRows = (signature: string) => write('prsUnseenRows', signature);

export const getUsageAttentionAck = () => read('usageAttentionAck');
export const setUsageAttentionAck = (signature: string) => write('usageAttentionAck', signature);


export const getLastFocusedSessionId = () => read('lastFocusedSessionId');
export const setLastFocusedSessionId = (id: string | null) => write('lastFocusedSessionId', id);

export const setFlyingAnimalsExcludedSprites = (value: string[]) => write('flyingAnimalsExcludedSprites', value);

export const getFlyingAnimalsOptions = () => normalizeFlyingAnimalsOptions({ flyingAnimalsExcludedSprites: read('flyingAnimalsExcludedSprites') });

const TERMINAL_DRAFT_KEY_PREFIX = 'glimmervoid-terminal-draft:';

export const getTerminalDraft = (sessionId: string): string => (sessionId ? getSessionString(`${TERMINAL_DRAFT_KEY_PREFIX}${sessionId}`) : '');
export const setTerminalDraft = (sessionId: string, text: string): void => {
  if (!sessionId) return;
  setSessionString(`${TERMINAL_DRAFT_KEY_PREFIX}${sessionId}`, text);
};
export const pruneTerminalDrafts = (liveSessionIds: ReadonlySet<string>): void => {
  removeSessionKeysWithPrefix(TERMINAL_DRAFT_KEY_PREFIX, (key) => liveSessionIds.has(key.slice(TERMINAL_DRAFT_KEY_PREFIX.length)));
};

const STAR_REQUEST_CLAIM_KEY = claimKey('star-hint', 'card');
export const isStarRequestClaimed = (now: number) => isNotificationClaimed(localStorageBackend, STAR_REQUEST_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
export const claimStarRequest = (now: number) => claimNotification(localStorageBackend, STAR_REQUEST_CLAIM_KEY, now, Number.POSITIVE_INFINITY);

const PUSH_TIP_CLAIM_KEY = claimKey('push-tip', 'phone');
export const isPushTipClaimed = (now: number) => isNotificationClaimed(localStorageBackend, PUSH_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
export const claimPushTip = (now: number) => claimNotification(localStorageBackend, PUSH_TIP_CLAIM_KEY, now, Number.POSITIVE_INFINITY);
