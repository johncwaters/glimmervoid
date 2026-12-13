import { centerSessionQuietly, getFocusedSessionId } from '../focus-view/focus-view.ts';
import { isPhoneLayout, onLayoutChange } from '../form-factor.ts';
import { canReturnToReviewQueue, onPhoneReviewScreenChanged, returnToReviewQueue } from '../github/review-queue-store.ts';
import { closePackPage, isPackPageOpen, onPackPageChanged } from '../packs/pack-page-store.ts';
import { phonePanelsFromDesktopViews } from '../phone/phone-panels-core.ts';
import { activatePhoneShell, deactivatePhoneShell, getPhoneSessionId, isPhoneShellActive, mountPhoneShell, syncPhoneHistory } from '../phone/phone-shell-gate.ts';
import { queryTag } from '../dom-helpers.ts';
import { getActiveView } from '../ui-prefs.ts';
import { noticeStack } from '../ui/notice.ts';
import { recolorTerminals } from '../session-card/terminal.ts';
import { isSettingsHash } from '../settings-link.ts';
import { activateSettingsSection, canReturnToSettingsList, onPhoneSettingsScreenChanged, returnToSettingsList } from '../settings/settings-panel-bridge.ts';
import { mountedViewModule } from './view-registry.ts';
import { btnHelp, btnMute } from './rail-controls.ts';
import { VIEW_TABS, acknowledgeViewAttention, clearSettingsHash, refreshViewOnShow, restoreDesktopViews } from './view-tabs.ts';

function mountPhoneLayout() {
  mountPhoneShell({
    panels: phonePanelsFromDesktopViews(VIEW_TABS),

    onScreenShown: (screenId: string) => {
      refreshViewOnShow(screenId);
      if (screenId !== 'settings') clearSettingsHash();
      acknowledgeViewAttention(screenId);
    },

    canGoBack: (screenId) => (screenId === 'settings' && canReturnToSettingsList()) || (screenId === 'prs' && canReturnToReviewQueue()) || (screenId === 'packs' && isPackPageOpen()),

    onBack: (screenId) => {
      if (screenId === 'settings') returnToSettingsList();
      if (screenId === 'prs') returnToReviewQueue();
      if (screenId === 'packs') closePackPage();
    },

    headerControls: [
      queryTag(document, '.header-title', 'h1'),
      queryTag(document, '#status-indicator', 'div'),
      queryTag(document, '#celebration-tray', 'div'),
      btnHelp,
      btnMute,
    ],

    noticeStack: noticeStack(),
  });
  onPhoneSettingsScreenChanged(syncPhoneHistory);
  onPhoneReviewScreenChanged(syncPhoneHistory);
  onPackPageChanged(syncPhoneHistory);
}

function linkedPackScreenId(): string | undefined {
  return getActiveView() === 'packs' && isPackPageOpen() ? 'packs' : undefined;
}

function applyFormFactorLayout(layout: string) {
  recolorTerminals();
  if (layout === 'phone') {
    const carriedSessionId = getFocusedSessionId();
    for (const viewTab of VIEW_TABS) mountedViewModule(viewTab.view)?.deactivate?.();
    const isSettingsLink = isSettingsHash(location.hash);
    void activatePhoneShell({
      sessionId: carriedSessionId ?? undefined,
      linkedScreenId: isSettingsLink ? 'settings' : linkedPackScreenId(),
    }).then((isActivated) => {
      if (isActivated && isSettingsLink) activateSettingsSection(null, null, location.hash);
      if (!isActivated && isPhoneLayout() && !isPhoneShellActive()) restoreDesktopViews();
    });
    return;
  }
  const carriedSessionId = getPhoneSessionId();
  deactivatePhoneShell();
  restoreDesktopViews();

  if (carriedSessionId) centerSessionQuietly(carriedSessionId);
}

function mountLayoutSwitch() {
  mountPhoneLayout();
  if (isPhoneLayout()) applyFormFactorLayout('phone');
  onLayoutChange(applyFormFactorLayout);
}

export { mountLayoutSwitch };
