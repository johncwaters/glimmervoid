import type { NoticeId, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { clock } from '#shared/clock.ts';
import { trackedReportNoticeText } from '#shared/post-turn-leftovers.ts';
import { REPO_SLUG } from '#shared/repo.ts';
import { reportDashboardTelemetry } from '../control-ws.ts';
import { el } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { button } from '../ui/button.ts';
import { createNotice, noticeStack } from '../ui/notice.ts';
import { UPDATES_ACTIONS_SETTING_ID, UPDATES_SECTION_ID } from '../feature-surfaces-core.ts';
import { createSettingsLink } from '../settings-link.ts';
import { shouldShowTelemetryNotice } from '../telemetry-notice-core.ts';
import { claimPushTip, claimStarRequest, getDismissedUpdate, isPushTipClaimed, isStarRequestClaimed, isTelemetryNoticeDismissed, setDismissedUpdate, setTelemetryNoticeDismissed } from '../ui-prefs.ts';
import { updateBanner } from '../updates-view-core.ts';
import { canOfferPush, onPushChoice } from '../web-push.ts';
import { activateSettingsHash } from './hash-routes.ts';
import { confirmServerRestart } from '../server-power.ts';
import { onUpdateApplied } from '../state/collections/update.ts';

const UPDATES_SECTION_HREF = createSettingsLink(UPDATES_SECTION_ID, UPDATES_ACTIONS_SETTING_ID, 'Update').href;

let dismissedUpdateBannerIdentity: string | null | undefined;
let dismissedSecurityNoticeText: string | null = null;
let onUpdateNoticeDismissed = () => {};

const updateNotice = createNotice({ id: 'update-notice', dismissLabel: 'Dismiss update notice', onDismiss: () => onUpdateNoticeDismissed() });

let isPostTurnLeftoversBannerDismissed = false;
const leftoversNotice = createNotice({
  id: 'post-turn-leftovers-notice',
  dismissLabel: 'Dismiss old report notice',
  onDismiss: () => { isPostTurnLeftoversBannerDismissed = true; },
});

const telemetryCat = el('span', 'notice-telemetry-cat');
telemetryCat.setAttribute('aria-hidden', 'true');
const telemetryNotice = createNotice({
  id: 'telemetry-notice',
  dismissLabel: 'Dismiss',
  leading: telemetryCat,
  onDismiss: () => setTelemetryNoticeDismissed(true),
});

const starTip = createTip('star-notice');
let pushTip: ReturnType<typeof createTip> | null = null;

noticeStack().append(updateNotice.element, leftoversNotice.element, telemetryNotice.element, starTip.notice.element);

function noticeLink(label: string, href: string, isExternal: boolean) {
  const link = el('a', 'notice-link', label);
  link.href = href;
  if (!isExternal) return link;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function updateIdentity(msg: ServerMessageOf<'update-status'>) {
  const { latestSha, latest } = msg;
  if (typeof latest === 'string' && latest) return latest;
  if (typeof latestSha === 'string' && latestSha) return latestSha;
  return null;
}

function updateNoticeActions(msg: ServerMessageOf<'update-status'>, mode: string) {
  const actions: HTMLElement[] = [];
  if (typeof msg.releaseUrl === 'string' && msg.releaseUrl) actions.push(noticeLink('View changes', msg.releaseUrl, true));
  if (mode === 'link') actions.push(noticeLink('Update', UPDATES_SECTION_HREF, false));
  if (mode === 'restart') actions.push(button({ variant: 'primary', size: 'small', label: 'Restart', action: 'restart-to-update', onClick: confirmServerRestart }));
  return actions;
}

function showUpdateBanner(msg: ServerMessageOf<'update-status'>) {
  const { mode, tone, text } = updateBanner(msg);
  const isSecurityNotice = tone === 'security';
  const readyVersion = msg.journalSummary?.readyVersion;
  if (!msg.updateAvailable && !readyVersion && !isSecurityNotice) {
    updateNotice.hide();
    return;
  }
  const updateId = readyVersion || updateIdentity(msg);
  const identity = updateId && mode === 'restart' ? `${updateId}:ready` : updateId;
  if (isSecurityNotice && text === dismissedSecurityNoticeText) return;
  if (!isSecurityNotice && dismissedUpdateBannerIdentity !== undefined && identity === dismissedUpdateBannerIdentity) return;
  if (!isSecurityNotice && identity && getDismissedUpdate() === identity) return;
  updateNotice.show({
    text,
    tone: isSecurityNotice ? 'failed' : undefined,
    actions: updateNoticeActions(msg, mode),
    command: mode === 'command' ? String(msg.command ?? '') : '',
  });
  onUpdateNoticeDismissed = () => {
    if (isSecurityNotice) {
      dismissedSecurityNoticeText = text;
      return;
    }
    dismissedUpdateBannerIdentity = identity;
    setDismissedUpdate(identity);
  };
}

onUpdateApplied((message) => {
  if (message.type === 'update-status') showUpdateBanner(message);
});

function showPostTurnLeftoversBanner({ repositories, command }: ServerMessageOf<'post-turn-leftovers'>) {
  if (repositories.length === 0) {
    leftoversNotice.hide();
    return;
  }
  if (isPostTurnLeftoversBannerDismissed) return;
  leftoversNotice.show({ text: trackedReportNoticeText(repositories.length), command });
}

function syncTelemetryBanner(settings: unknown) {
  if (!shouldShowTelemetryNotice(settings, isTelemetryNoticeDismissed())) {
    telemetryNotice.hide();
    return;
  }
  if (telemetryNotice.isShown()) return;
  const settingsLink = noticeLink("What's collected", createSettingsLink('privacy', 'telemetry-enabled', "What's collected").href, false);
  settingsLink.addEventListener('click', () => {
    setTelemetryNoticeDismissed(true);
    telemetryNotice.hide();
  });
  telemetryNotice.show({ text: 'Glimmervoid collects usage data to help us improve it. No prompts or project information are collected.', actions: [settingsLink] });
}

type TipNoticeContent = {
  text: string;
  meta?: string;
  actionLabel: string;
  onAction: () => void;
  onDismiss?: () => void;
  claimOnSight: () => boolean;
};

function watchUntilSeen(element: HTMLElement, onSeen: () => void) {
  let isIntersecting = false;
  const checkSeen = () => {
    if (!isIntersecting || document.visibilityState !== 'visible') return;
    stopWatching();
    onSeen();
  };
  const observer = new IntersectionObserver((entries) => {
    isIntersecting = entries.at(-1)?.isIntersecting ?? false;
    checkSeen();
  });
  function stopWatching() {
    observer.disconnect();
    document.removeEventListener('visibilitychange', checkSeen);
  }
  observer.observe(element);
  document.addEventListener('visibilitychange', checkSeen);
  return stopWatching;
}

function createTip(id: NoticeId) {
  let stopWatching = () => {};
  let dismissShownTip = () => {};
  const close = () => {
    stopWatching();
    notice.hide();
  };
  const notice = createNotice({ id, isTip: true, dismissLabel: 'Dismiss', onDismiss: () => dismissShownTip() });

  const show = ({ text, meta = '', actionLabel, onAction, onDismiss = () => {}, claimOnSight }: TipNoticeContent) => {
    const actionButton = button({ variant: 'primary', size: 'small', label: actionLabel, action: 'open-tip', onClick: () => { close(); onAction(); } });
    dismissShownTip = () => {
      close();
      onDismiss();
    };
    notice.show({ text, meta, actions: [actionButton] });
    stopWatching = watchUntilSeen(notice.element, () => {
      if (!claimOnSight()) close();
    });
  };

  return { notice, show, close };
}

function reportStarAction(action: 'shown' | 'open' | 'dismiss') {
  reportDashboardTelemetry('operator_action', { surface: 'star', action });
}

function showStarNotice() {
  if (starTip.notice.isShown()) return;
  if (isStarRequestClaimed(clock.nowMs())) {
    reportStarAction('shown');
    return;
  }
  starTip.show({
    text: 'Enjoying Glimmervoid? A star on GitHub helps others find it.',
    actionLabel: 'Star on GitHub',
    onAction: () => {
      reportStarAction('open');
      openExternalUrl(`https://github.com/${REPO_SLUG}`);
    },
    onDismiss: () => reportStarAction('dismiss'),
    claimOnSight: () => {
      if (!claimStarRequest(clock.nowMs())) return false;
      reportStarAction('shown');
      return true;
    },
  });
}

function showPushNotice() {
  if (pushTip || !isPhoneLayout() || !canOfferPush() || isPushTipClaimed(clock.nowMs())) return;
  pushTip = createTip('push-notice');
  noticeStack().append(pushTip.notice.element);
  onPushChoice(pushTip.close);
  pushTip.show({
    text: 'This phone can notify you when a session needs you, even with Glimmervoid closed.',
    actionLabel: 'Set up notifications',
    onAction: () => { activateSettingsHash(createSettingsLink('browser-notifications', 'push-notifications', 'Push notifications').hash); },
    claimOnSight: () => claimPushTip(clock.nowMs()),
  });
}

export { showPostTurnLeftoversBanner, showPushNotice, showStarNotice, syncTelemetryBanner };
