import type { NotifyAlertGroup, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { QUIET_NOTIFY_CATEGORIES } from '#shared/contracts/session.ts';
import { ALERT_NEWS_URGENCY, alertNewsToSound } from './alert-sound-core.ts';
import type { AlertNews } from './alert-sound-core.ts';
import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { describeFailure } from './client-error-core.ts';
import { reportToServerLog, sendControlMsg } from './control-ws.ts';
import { alertGroupBannerOptions, desktopNotificationOptions, foldAlertGroupLines } from './desktop-notification-core.ts';
import { el } from './dom-helpers.ts';
import { isPhoneLayout } from './form-factor.ts';
import { localStorageBackend } from './local-store.ts';
import { claimKey, claimNotification } from './notify-dedupe-core.ts';
import { getVisiblePhoneSessionId } from './phone/phone-shell-gate.ts';
import { sessionName, sessionUIs } from './session-card/card-registry.ts';
import { getSoundId, isNotificationsEnabled, isSoundEnabled } from './ui-prefs.ts';
import { button } from './ui/button.ts';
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

function notificationPermissionHint(): string | null {
  if (!notificationsSupported() && !window.isSecureContext) return 'Browsers allow desktop notifications only over HTTPS or on localhost, and this page is plain HTTP on another address. Open the dashboard on localhost, or use Telegram.';
  if (!notificationsSupported()) return 'This browser does not support desktop notifications.';
  if (notificationPermission() === 'denied' && isNotificationsEnabled()) return 'Blocked by the browser. Allow notifications for this site in its site settings.';
  return null;
}

export function currentNotificationChoice(): 'on' | 'off' | 'ask' {
  if (!notificationsSupported() || !isNotificationsEnabled()) return 'off';
  const permission = notificationPermission();
  if (permission === 'granted') return 'on';
  if (permission === 'default') return 'ask';
  return 'off';
}

function canAskNotificationPermission() {
  return isNotificationsEnabled() && notificationPermission() === 'default';
}

export function createNotificationPermissionControl(onAnswered: () => void = () => {}) {
  const control = el('div', 'notification-permission');
  const render = () => {
    const hint = notificationPermissionHint();
    control.replaceChildren();
    control.hidden = !hint && !canAskNotificationPermission();
    if (hint) {
      control.append(el('p', 'notification-permission-hint text-meta text-text-muted', hint));
      return;
    }
    const enableButton = button({ variant: 'secondary', label: 'Enable desktop notifications' });
    enableButton.addEventListener('click', () => {
      enableButton.disabled = true;
      void ensureNotificationPermission().then(() => {
        render();
        onAnswered();
      });
    });
    control.append(enableButton);
  };
  render();
  return { element: control, refresh: render };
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
  const onlySessionUi = group.sessionIds.length === 1 ? sessionUIs.get(msg.session) : undefined;
  const title = group.sessionIds.length > 1 ? `${group.sessionIds.length} sessions` : (onlySessionUi ? sessionName(onlySessionUi) : 'Glimmervoid');
  try {
    const notification = new notificationApi(title, alertGroupBannerOptions(group, alertGroupLines.lines));
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    for (const sessionId of group.sessionIds) {
      if (sessionUIs.has(sessionId)) rememberShownNotification(sessionId, notification);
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

function alertWhileFocused(msg: ServerMessageOf<'notify'>) {
  const isViewingSession = isPhoneLayout()
    ? getVisiblePhoneSessionId() === msg.session
    : sessionUIs.get(msg.session)?._isActiveViewer?.() === true;
  if (isViewingSession) {
    sendControlMsg({ type: 'alert-seen', id: msg.session });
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
  const sessionUi = sessionUIs.get(sessionId);
  const shownSessionName = sessionUi ? sessionName(sessionUi) : '';
  try {
    const notification = new notificationApi(shownSessionName || 'Glimmervoid', desktopNotificationOptions(session, category, message));
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    if (sessionUi) rememberShownNotification(sessionId, notification);
  } catch {
  }
}
