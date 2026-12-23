import './tailwind.css';

import { describeFailure } from './client-error-core.ts';
import { superviseConnection } from './connection-supervisor.ts';
import { connectControl, reportDashboardTelemetry, reportNoticeShown, reportToServerLog, sendControlMsg } from './control-ws.ts';
import { isEmbedded } from './embed/embed-frame.ts';
import { mountEmbedMode } from './embed/embed-mode.ts';
import { routeExternalAnchorsThroughHost } from './external-link.ts';
import { applyFlyingAnimals } from './flying-animals.ts';
import { trackVisibleViewport } from './visible-viewport.ts';
import { initFormFactor, isPhoneLayout, onLayoutChange } from './form-factor.ts';
import { sessionRowPrSignals } from './github/SessionPrChips.tsx';
import { whenBundledMonoFontLoads } from './mono-font.ts';
import { setAccountSignIn } from './session-card/card-account.ts';
import { openAgentAccountDialog } from './dialogs.ts';
import { connectableAgentOf } from './agent-logins.ts';
import { refreshTerminalFonts } from './session-card/lifecycle.ts';
import { prewarmDataSocket } from './session-card/terminal-data-socket.ts';
import { addSessionRowSignalSource } from './session-row/session-row-signals.ts';
import { applyTheme, onUnicornThemeEntered } from './theme.ts';
import { setTraceRequestSender } from './trace-store.ts';
import { getLastFocusedSessionId, getThemeId, isCameraGesturesEnabled, isFlyingAnimalsEnabled, onCameraGesturesEnabledChange } from './ui-prefs.ts';
import { setUsageRequestSender } from './usage/usage-store.ts';
import { setDisplayOpener } from './focus-view/display-link.ts';
import { setBoardsViewOpener } from './whiteboard/board-chips.ts';
import { loadPageToken } from './ws-token.ts';

import { wireViewerFocus } from './boot/viewer-focus.ts';
import { mountViewTabs, openBoardsSurface, openDisplayOfSession } from './boot/view-tabs.ts';
import { wireHashRouting } from './boot/hash-routes.ts';
import { mountBanners } from './boot/Banners.tsx';
import { mountRailControls, mountRailTrays } from './boot/RailControls.tsx';
import { mountConnectionScreen, scheduleServerUnreachableHint } from './boot/connection-screen.ts';
import { wireSessionsCollection, wireStatusPainters } from './boot/session-frames.ts';
import { wireSettingsCollection } from './boot/dashboard-settings.ts';
import { wireMessageDispatch } from './boot/message-dispatch.ts';
import { mountLayoutSwitch } from './boot/layout-switch.ts';
import { mountCameraLight } from './gestures/CameraLight.tsx';
import { wireDashboardShortcuts } from './boot/shortcuts-dispatch.ts';
import { wireClientErrorReporting } from './boot/client-errors.ts';
import { serviceWorkerUrl } from './server-url.ts';

applyTheme(getThemeId());
if (!isEmbedded()) onUnicornThemeEntered(() => {
  void import('./alert-sound.ts').then(
    (alertSound) => alertSound.playNyanJingle(),
    (error: unknown) => reportToServerLog('alert-sound', `nyan jingle failed to load: ${describeFailure(error)}`),
  );
});
applyFlyingAnimals(isFlyingAnimalsEnabled());

initFormFactor();
trackVisibleViewport();
mountEmbedMode();
routeExternalAnchorsThroughHost(document);

mountConnectionScreen();
mountBanners({ reportTelemetry: reportDashboardTelemetry, reportNoticeShown });

wireStatusPainters();
wireSessionsCollection();
wireSettingsCollection();

setUsageRequestSender(sendControlMsg);
setTraceRequestSender({
  readAfter: (id, after) => sendControlMsg({ type: 'session-trace', id, after }),
  readEndingAt: (id, endingAt) => sendControlMsg({ type: 'session-trace', id, endingAt }),
});
addSessionRowSignalSource(sessionRowPrSignals, 'links');
setBoardsViewOpener(openBoardsSurface);
setDisplayOpener(openDisplayOfSession);
setAccountSignIn((agentId, accountId) => {
  const agent = connectableAgentOf(agentId);
  if (!agent) return;
  openAgentAccountDialog(agent, accountId);
});


wireMessageDispatch();


mountRailControls();

wireHashRouting();

mountRailTrays();

mountViewTabs();

mountLayoutSwitch();


wireDashboardShortcuts();

mountCameraLight();
let hasRequestedGestureControl = false;
function syncCameraGestures() {
  if (isEmbedded()) return;
  if (!hasRequestedGestureControl && (!isCameraGesturesEnabled() || isPhoneLayout())) return;
  hasRequestedGestureControl = true;
  void import('./gestures/gesture-control.ts').then(
    (gestureControl) => gestureControl.syncGestureControl(),
    (error: unknown) => reportToServerLog('camera-gestures', `gesture control failed to load: ${describeFailure(error)}`),
  );
}
onCameraGesturesEnabledChange(syncCameraGestures);
onLayoutChange(syncCameraGestures);
syncCameraGestures();

wireViewerFocus();
wireClientErrorReporting();


whenBundledMonoFontLoads(refreshTerminalFonts);

if (!isEmbedded() && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(serviceWorkerUrl()).catch(() => {});
}

scheduleServerUnreachableHint();
superviseConnection();
connectControl();

const restorableSessionId = getLastFocusedSessionId();
if (restorableSessionId) void loadPageToken().then(() => prewarmDataSocket(restorableSessionId));
