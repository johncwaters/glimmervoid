import { Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { clock } from '#shared/clock.ts';
import { REPO_SLUG } from '#shared/repo.ts';
import { queryTag } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { UPDATES_ACTIONS_SETTING_ID, UPDATES_SECTION_ID } from '../feature-surfaces-core.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { confirmServerRestart } from '../server-power.ts';
import { settingsHash } from '../settings-link.ts';
import { onUpdateApplied } from '../state/collections/update.ts';
import {
  claimNotifyPermissionTip,
  claimPushTip,
  claimStarRequest,
  getDismissedUpdate,
  isNotifyPermissionTipClaimed,
  isPushTipClaimed,
  isStarRequestClaimed,
  isTelemetryNoticeDismissed,
  setDismissedUpdate,
  setTelemetryNoticeDismissed,
} from '../ui-prefs.ts';
import { Button } from '../ui/Button.tsx';
import { Notice } from '../ui/Notice.tsx';
import { mountIsland } from '../ui/island.ts';
import type { NoticeShownPayload } from '../ui/notice-core.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { canOfferPush, onPushChoice } from '../web-push.ts';
import { ensureNotificationPermission, onNotificationPermissionAskable } from '../notifications.ts';
import {
  INITIAL_BANNERS_STATE,
  TELEMETRY_NOTICE_TEXT,
  closeNotifyPermissionTipState,
  closePushTipState,
  closeStarTipState,
  dismissLeftoversBannerState,
  dismissTelemetryBannerState,
  dismissUpdateBannerState,
  hasUpdateActions,
  nextLeftoversBannerState,
  nextTelemetryBannerState,
  nextUpdateBannerState,
  showNotifyPermissionTipState,
  showPushTipState,
  showStarTipState,
} from './banners-core.ts';
import type { BannersState } from './banners-core.ts';
import { activateSettingsHash } from './hash-routes.ts';
import { onDocumentVisibilityChange } from './viewer-focus.ts';

interface BannerReporters {
  reportTelemetry: (event: 'operator_action', properties: object) => void;
  reportNoticeShown: (report: NoticeShownPayload) => void;
}

const UPDATES_SECTION_HREF = settingsHash(UPDATES_SECTION_ID, UPDATES_ACTIONS_SETTING_ID);
const TELEMETRY_SETTINGS_HREF = '#settings/privacy/telemetry-enabled';
const PUSH_SETTINGS_HASH = '#settings/browser-notifications/push-notifications';

const bannersState = createSyncedSignal<BannersState>(INITIAL_BANNERS_STATE);
let reporters: BannerReporters = {
  reportTelemetry: () => {},
  reportNoticeShown: () => {},
};

function reportStarAction(action: 'shown' | 'open' | 'dismiss'): void {
  reporters.reportTelemetry('operator_action', { surface: 'star', action });
}

function watchUntilSeen(element: HTMLElement, onSeen: () => void): () => void {
  let isIntersecting = false;
  let detachVisibility = () => {};
  const stopWatching = () => {
    observer.disconnect();
    detachVisibility();
  };
  const checkSeen = () => {
    if (!isIntersecting || document.visibilityState !== 'visible') return;
    stopWatching();
    onSeen();
  };
  const observer = new IntersectionObserver((entries) => {
    isIntersecting = entries.at(-1)?.isIntersecting ?? false;
    checkSeen();
  });
  observer.observe(element);
  detachVisibility = onDocumentVisibilityChange(checkSeen);
  return stopWatching;
}

function dismissUpdateBanner(): void {
  const { nextState, persistDismissedIdentity } = dismissUpdateBannerState(bannersState.peek());
  bannersState.update(nextState);
  if (persistDismissedIdentity.shouldPersist) setDismissedUpdate(persistDismissedIdentity.identity);
}

function dismissTelemetryBanner(): void {
  setTelemetryNoticeDismissed(true);
  bannersState.update(dismissTelemetryBannerState);
}

function openStarRepo(): void {
  bannersState.update(closeStarTipState);
  reportStarAction('open');
  openExternalUrl(`https://github.com/${REPO_SLUG}`);
}

function dismissStarTip(): void {
  bannersState.update(closeStarTipState);
  reportStarAction('dismiss');
}

function claimStarOnSight(): void {
  if (!claimStarRequest(clock.nowMs())) {
    bannersState.update(closeStarTipState);
    return;
  }
  reportStarAction('shown');
}

function openPushSettings(): void {
  bannersState.update(closePushTipState);
  activateSettingsHash(PUSH_SETTINGS_HASH);
}

function claimPushOnSight(): void {
  if (!claimPushTip(clock.nowMs())) bannersState.update(closePushTipState);
}

function closeNotifyPermissionTip(): void {
  claimNotifyPermissionTip(clock.nowMs());
  bannersState.update(closeNotifyPermissionTipState);
}

function allowNotifications(): void {
  closeNotifyPermissionTip();
  void ensureNotificationPermission();
}

function Banners(props: { state: BannersState }): JSX.Element {
  const [starElement, setStarElement] = createSignal<HTMLDivElement | null>(null);
  const [pushElement, setPushElement] = createSignal<HTMLDivElement | null>(null);
  const starWatchRevision = createMemo(() => (props.state.starTip.shown && starElement() ? props.state.starTip.revision : 0));
  const pushWatchRevision = createMemo(() => (props.state.pushTip.shown && pushElement() ? props.state.pushTip.revision : 0));

  createEffect(
    () => starWatchRevision(),
    (revision) => {
      const element = starElement();
      if (revision === 0 || !element) return;
      return watchUntilSeen(element, claimStarOnSight);
    },
  );

  createEffect(
    () => pushWatchRevision(),
    (revision) => {
      const element = pushElement();
      if (revision === 0 || !element) return;
      return watchUntilSeen(element, claimPushOnSight);
    },
  );

  return (
    <>
      <Notice
        id="update-notice"
        dismissLabel="Dismiss update notice"
        onDismiss={dismissUpdateBanner}
        shown={props.state.update.shown}
        text={props.state.update.text}
        tone={props.state.update.tone}
        command={props.state.update.command}
        onShown={(payload) => reporters.reportNoticeShown(payload)}
        actions={hasUpdateActions(props.state.update)
          ? (
            <>
              <Show when={props.state.update.releaseUrl}>
                {(releaseUrl) => (
                  <a class="notice-link" href={releaseUrl()} target="_blank" rel="noopener noreferrer">
                    View changes
                  </a>
                )}
              </Show>
              <Show when={props.state.update.mode === 'link'}>
                <a class="notice-link" href={UPDATES_SECTION_HREF}>
                  Update
                </a>
              </Show>
              <Show when={props.state.update.mode === 'restart'}>
                <Button
                  variant="primary"
                  size="small"
                  label="Restart"
                  action="restart-to-update"
                  onClick={confirmServerRestart}
                />
              </Show>
            </>
          )
          : undefined}
      />
      <Notice
        id="post-turn-leftovers-notice"
        dismissLabel="Dismiss old report notice"
        onDismiss={() => { bannersState.update(dismissLeftoversBannerState); }}
        shown={props.state.leftovers.shown}
        text={props.state.leftovers.text}
        command={props.state.leftovers.command}
        onShown={(payload) => reporters.reportNoticeShown(payload)}
      />
      <Notice
        id="telemetry-notice"
        dismissLabel="Dismiss"
        leading={<span class="notice-telemetry-cat" aria-hidden="true" />}
        onDismiss={dismissTelemetryBanner}
        shown={props.state.telemetryShown}
        text={TELEMETRY_NOTICE_TEXT}
        onShown={(payload) => reporters.reportNoticeShown(payload)}
        actions={(
          <a class="notice-link" href={TELEMETRY_SETTINGS_HREF} onClick={dismissTelemetryBanner}>
            What&apos;s collected
          </a>
        )}
      />
      <Notice
        id="star-notice"
        isTip
        dismissLabel="Dismiss"
        ref={setStarElement}
        onDismiss={dismissStarTip}
        shown={props.state.starTip.shown}
        text={props.state.starTip.text}
        meta={props.state.starTip.meta}
        actions={(
          <Button
            variant="primary"
            size="small"
            label={props.state.starTip.actionLabel}
            action="open-tip"
            onClick={openStarRepo}
          />
        )}
      />
      <Notice
        id="notify-permission-notice"
        isTip
        dismissLabel="Dismiss"
        onDismiss={closeNotifyPermissionTip}
        shown={props.state.notifyPermissionTip.shown}
        text={props.state.notifyPermissionTip.text}
        meta={props.state.notifyPermissionTip.meta}
        actions={(
          <Button
            variant="primary"
            size="small"
            label={props.state.notifyPermissionTip.actionLabel}
            action="allow-notifications"
            onClick={allowNotifications}
          />
        )}
      />
      <Show when={props.state.hasPushTip}>
        <Notice
          id="push-notice"
          isTip
          dismissLabel="Dismiss"
          ref={setPushElement}
          onDismiss={() => { bannersState.update(closePushTipState); }}
          shown={props.state.pushTip.shown}
          text={props.state.pushTip.text}
          meta={props.state.pushTip.meta}
          actions={(
            <Button
              variant="primary"
              size="small"
              label={props.state.pushTip.actionLabel}
              action="open-tip"
              onClick={openPushSettings}
            />
          )}
        />
      </Show>
    </>
  );
}

function showUpdateBanner(msg: ServerMessageOf<'update-status'>): void {
  bannersState.update((state) => nextUpdateBannerState(state, msg, getDismissedUpdate()));
}

function showPostTurnLeftoversBanner(msg: ServerMessageOf<'post-turn-leftovers'>): void {
  bannersState.update((state) => nextLeftoversBannerState(state, msg));
}

function syncTelemetryBanner(settings: unknown): void {
  bannersState.update((state) => nextTelemetryBannerState(state, settings, isTelemetryNoticeDismissed()));
}

function showStarNotice(): void {
  if (bannersState.peek().starTip.shown) return;
  if (isStarRequestClaimed(clock.nowMs())) {
    reportStarAction('shown');
    return;
  }
  bannersState.update(showStarTipState);
}

function showPushNotice(): void {
  if (bannersState.peek().hasPushTip || !isPhoneLayout() || !canOfferPush() || isPushTipClaimed(clock.nowMs())) return;
  onPushChoice(() => { bannersState.update(closePushTipState); });
  bannersState.update(showPushTipState);
}

function showNotifyPermissionNotice(): void {
  if (bannersState.peek().notifyPermissionTip.shown || isPhoneLayout() || isNotifyPermissionTipClaimed(clock.nowMs())) return;
  bannersState.update(showNotifyPermissionTipState);
}

function mountBanners(nextReporters: BannerReporters): void {
  reporters = nextReporters;
  onNotificationPermissionAskable(showNotifyPermissionNotice);
  onUpdateApplied((message) => {
    if (message.type === 'update-status') showUpdateBanner(message);
  });
  mountIsland(
    queryTag(document, '#notice-stack', 'div'),
    () => <Banners state={bannersState.read()} />,
    { lifecycleHost: document.documentElement },
  );
}

export { mountBanners, showPostTurnLeftoversBanner, showPushNotice, showStarNotice, syncTelemetryBanner };
