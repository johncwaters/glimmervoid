import type { NotifyAlertGroup, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { remoteRowOf, sessionHash } from '#shared/session-link.ts';
import { QUIET_NOTIFY_CATEGORIES } from '#shared/contracts/session.ts';
import { ALERT_NEWS_URGENCY, alertNewsToSound } from './alert-sound-core.ts';
import type { AlertNews } from './alert-sound-core.ts';
import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { describeFailure } from './client-error-core.ts';
import { reportToServerLog, sendControlMsg } from './control-ws.ts';
import { alertGroupBannerOptions, desktopNotificationOptions, foldAlertGroupLines } from './desktop-notification-core.ts';
import { isPhoneLayout } from './form-factor.ts';
import { localStorageBackend } from './local-store.ts';
import { claimKey, claimNotification } from './notify-dedupe-core.ts';
import { getVisiblePhoneSessionId } from './phone/phone-shell-gate.ts';
import { alertedSessionName, sessionIdOfRow, settledRowIdsOf } from './machines/alerted-session.ts';
import { sessionUIs } from './session-card/card-registry.ts';
import { onMachinesApplied } from './state/collections/machines.ts';
import { getSoundId, isNotificationsEnabled, isSoundEnabled } from './ui-prefs.ts';
import { clock } from '#shared/clock.ts';

type AlertSoundModule = typeof import('./alert-sound.ts');

let pendingAlertSoundLoad: Promise<AlertSoundModule | null> | null = null;

function loadAlertSound(): Promise<AlertSoundModule | null> {
  pendingAlertSoundLoad ??= import('./alert-sound.ts').catch((error: unknown) => {
    pendingAlertSoundLoad = null;
    reportToServerLog('alert-sound', `alert sound failed to load: ${describeFailure(error)}`);
    return null;
  });
  return pendingAlertSoundLoad;
}

export function keepChosenAlertSound(): void {
  if (!isSoundEnabled()) return;
  void loadAlertSound().then((alertSound) => alertSound?.keepAlertSound(getSoundId()));
}

function soundAlert({ group, category }: ServerMessageOf<'notify'>) {
  const soundId = getSoundId();
  const news = alertNewsToSound(soundId, category);
  if (!claimGroupSound(group, news) || !isSoundEnabled()) return;
  void loadAlertSound().then((alertSound) => alertSound?.playAlertSound(soundId, news));
}

function getNotificationApi() {
  if (typeof Notification === 'undefined') return null;
  return Notification;
}

export function notificationsSupported() {
  return getNotificationApi() !== null;
}

function notificationPermission() {
  const notificationApi = getNotificationApi();
  if (!notificationApi) return 'unavailable';
  return notificationApi.permission;
}

export async function ensureNotificationPermission(): Promise<NotificationPermission> {
  const notificationApi = getNotificationApi();
  if (!notificationApi) return 'denied';
  if (notificationApi.permission !== 'default') return notificationApi.permission;
  try {
    return await notificationApi.requestPermission();
  } catch {
    return notificationApi.permission;
  }
}

export function notificationPermissionHint(): string | null {
  if (!notificationsSupported() && !window.isSecureContext) return 'Browsers allow desktop notifications only over HTTPS or on localhost, and this page is plain HTTP on another address. Open the dashboard on localhost, or use Telegram.';
  if (!notificationsSupported()) return 'This browser does not support desktop notifications.';
  if (notificationPermission() === 'denied' && isNotificationsEnabled()) return 'Blocked by the browser. Allow notifications for this site in its site settings.';
  return null;
}

export function canAskNotificationPermission() {
  return isNotificationsEnabled() && notificationPermission() === 'default';
}

const permissionAskableListeners = new Set<() => void>();

export function onNotificationPermissionAskable(listener: () => void) {
  permissionAskableListeners.add(listener);
}

const NOTIFICATIONS_ERROR_SOURCE = 'Notifications';
const BLOCKED_NOTIFICATIONS_TEXT = 'Desktop notifications are blocked by the browser, so alerts show only in this tab. Allow notifications for this site to get them again.';

const shownNotificationsBySession = new Map<string, Set<Notification>>();
let hasReportedBlockedNotifications = false;

function reportBlockedNotificationsOnce() {
  if (hasReportedBlockedNotifications) return;
  hasReportedBlockedNotifications = true;
  reportHeaderError({ source: NOTIFICATIONS_ERROR_SOURCE, message: BLOCKED_NOTIFICATIONS_TEXT });
}

function rememberShownNotification(sessionId: string, notification: Notification) {
  const shownForSession = shownNotificationsBySession.get(sessionId) ?? new Set<Notification>();
  shownForSession.add(notification);
  shownNotificationsBySession.set(sessionId, shownForSession);
  notification.addEventListener('close', () => shownForSession.delete(notification));
}

export function closeSessionNotifications(sessionId: string) {
  const shownForSession = shownNotificationsBySession.get(sessionId);
  if (!shownForSession) return;
  shownNotificationsBySession.delete(sessionId);
  for (const notification of shownForSession) notification.close();
}

onMachinesApplied((message) => {
  for (const rowId of settledRowIdsOf(message)) closeSessionNotifications(rowId);
});

function openFromBanner(notification: Notification, sessionId: string | null) {
  notification.onclick = () => {
    window.focus();
    if (sessionId !== null && remoteRowOf(sessionId) !== null) location.hash = sessionHash(sessionId);
    notification.close();
  };
}

function isDesktopNotificationWanted(ignoreFocus: boolean) {
  if (!notificationsSupported() || !isNotificationsEnabled()) return false;
  return ignoreFocus || !document.hasFocus();
}

function canShowDesktopNotification() {
  return isDesktopNotificationWanted(false) && notificationPermission() === 'granted';
}

let alertGroupLines: { groupId: number; lines: string[] } | null = null;

function showAlertGroupBanner(msg: ServerMessageOf<'notify'>, group: NotifyAlertGroup) {
  const notificationApi = getNotificationApi();
  if (!notificationApi) return;
  alertGroupLines = foldAlertGroupLines(alertGroupLines, group, msg.message);
  clearHeaderError(NOTIFICATIONS_ERROR_SOURCE);
  if (!claimNotification(localStorageBackend, claimKey(`group-${group.id}`, `${msg.session}-${msg.category}`), clock.nowMs())) return;
  const isOnlySession = group.sessionIds.length === 1;
  const title = isOnlySession ? alertedSessionName(msg.session) || 'Glimmervoid' : `${group.sessionIds.length} sessions`;
  try {
    const notification = new notificationApi(title, alertGroupBannerOptions(group, alertGroupLines.lines));
    openFromBanner(notification, isOnlySession ? msg.session : null);
    for (const sessionId of group.sessionIds) {
      if (alertedSessionName(sessionId) !== null) rememberShownNotification(sessionId, notification);
    }
  } catch {
  }
}

let lastSoundedGroup: { id: number; urgency: number } | null = null;

function claimGroupSound(group: NotifyAlertGroup | undefined, news: AlertNews): boolean {
  if (!group) return true;
  const urgency = ALERT_NEWS_URGENCY[news];
  if (group.id === lastSoundedGroup?.id && urgency <= lastSoundedGroup.urgency) return false;
  lastSoundedGroup = { id: group.id, urgency };
  return true;
}

export function reportAlertSeen(alertedId: string) {
  sendControlMsg({ type: 'alert-seen', id: alertedId });
}

function alertWhileFocused(msg: ServerMessageOf<'notify'>) {
  const sessionId = sessionIdOfRow(msg.session);
  const isViewingSession = isPhoneLayout()
    ? getVisiblePhoneSessionId() === sessionId
    : sessionUIs.get(sessionId)?._isActiveViewer?.() === true;
  if (isViewingSession) {
    reportAlertSeen(msg.session);
    return;
  }
  soundAlert(msg);
}

function showBanner(msg: ServerMessageOf<'notify'>, group: NotifyAlertGroup | undefined) {
  if (group) {
    showAlertGroupBanner(msg, group);
    return;
  }
  showDesktopNotification(msg);
}

function isBannerSilentOnThisPlatform() {
  const userAgentData: unknown = Reflect.get(navigator, 'userAgentData');
  if (typeof userAgentData !== 'object' || userAgentData === null) return false;
  return Reflect.get(userAgentData, 'platform') === 'macOS';
}

function showQuietNotice(msg: ServerMessageOf<'notify'>) {
  if (document.hasFocus() || !canShowDesktopNotification()) return;
  showDesktopNotification(msg);
}

export function alertFromNotify(msg: ServerMessageOf<'notify'>) {
  if (QUIET_NOTIFY_CATEGORIES.has(msg.category ?? '')) {
    showQuietNotice(msg);
    return;
  }
  if (document.hasFocus()) {
    alertWhileFocused(msg);
    return;
  }
  if (canAskNotificationPermission()) for (const listener of permissionAskableListeners) listener();
  const group = msg.group;
  if (canShowDesktopNotification()) {
    showBanner(msg, group);
    if (!isBannerSilentOnThisPlatform()) return;
  }
  if (isDesktopNotificationWanted(false) && notificationPermission() === 'denied') reportBlockedNotificationsOnce();
  const isGroupStartedUnheard = group?.isStart === false && group.id !== lastSoundedGroup?.id;
  if (isGroupStartedUnheard) return;
  soundAlert(msg);
}

function showDesktopNotification({
  session,
  category,
  message,
  ignoreFocus = false,
}: { session?: unknown; category?: unknown; message?: unknown; ignoreFocus?: unknown; [key: string]: unknown } = {}) {
  const notificationApi = getNotificationApi();
  if (!notificationApi || !isDesktopNotificationWanted(!!ignoreFocus)) return;
  if (notificationApi.permission === 'denied') reportBlockedNotificationsOnce();
  if (notificationApi.permission !== 'granted') return;
  clearHeaderError(NOTIFICATIONS_ERROR_SOURCE);

  if (!claimNotification(localStorageBackend, claimKey(session, category), clock.nowMs())) return;
  const sessionId = typeof session === 'string' ? session : '';
  const shownSessionName = alertedSessionName(sessionId);
  try {
    const notification = new notificationApi(shownSessionName || 'Glimmervoid', desktopNotificationOptions(session, category, message));
    openFromBanner(notification, sessionId);
    if (shownSessionName !== null) rememberShownNotification(sessionId, notification);
  } catch {
  }
}
