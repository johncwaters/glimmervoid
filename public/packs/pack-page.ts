import { snapshot } from 'solid-js';
import { DEFAULT_REPLY_TIMEOUT_MS, clearHeaderError, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { revealAddedSession } from '../session-actions.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import packFolderRemoveAction from '../state/actions/pack-folder-remove.ts';
import packLaunchAction from '../state/actions/pack-launch.ts';
import packSourceEnableAction from '../state/actions/pack-source-enable.ts';
import { onPacksStatusReceived, packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import type { ActionResult } from '../state/define-action.ts';
import { reportTerminalColors } from '../terminal-color-report.ts';
import { applyTheme, currentThemeColors, onThemeShown } from '../theme.ts';
import { setThemeId } from '../ui-prefs.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { PackPageActions, PackPageProps } from './PackPage.tsx';
import { kindGlyphPath, packRequestStatusOf, requestDismissal, requestPackApproval, runPackRequest } from './pack-approval-content.ts';
import type { PackRequestOutcome } from './pack-approval-content.ts';
import { installHoldReason, packPageViewOf, packSlugToRead } from './pack-page-core.ts';
import type { PackDetails, PackPageView } from './pack-page-core.ts';
import { closePackPage, onPackPageChanged, openPackPageTarget } from './pack-page-store.ts';
import { requestSettings } from './pack-settings-view.ts';
import { openFirstPackPanel } from './pack-views.ts';

const PAGE_ERROR_SOURCES = ['Packs', 'Approve pack', 'Remove pack folder', 'Add session'] as const;
const DISMISSED_TEXT = 'Dismissed. Off until you approve it.';
const requestedPackNames = new Set<string>();
const shownPacks = createSyncedSignal({ status: snapshot(packsSnapshot()) });
const shownThemeId = createSyncedSignal(currentThemeColors().id);
const shownDetails = createSyncedSignal<PackDetails | null>(null);
const dismissedRequest = createSyncedSignal<{ packName: string; fingerprint: string | null } | null>(null);
let latestReadId = 0;

async function readPackDetails(slug: string | null, packName: string): Promise<PackDetails> {
  try {
    const response = await sendControlRequest('pack-details-get', { slug, pack: packName }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS });
    if (response.type !== 'pack-details-result') return { row: null, readme: null, error: 'Unexpected pack details reply.' };
    if (!response.ok || response.row === undefined) return { row: null, readme: null, error: response.error ?? 'Could not read this pack.' };
    return { row: response.row, readme: response.readme ?? null, error: null };
  } catch (error) {
    return { row: null, readme: null, error: requestFailureText(error, DEFAULT_REPLY_TIMEOUT_MS) };
  }
}

async function refreshDetails(): Promise<void> {
  latestReadId += 1;
  const target = openPackPageTarget();
  const status = packsSnapshot();
  if (target === null || status === null) return;
  const readId = latestReadId;
  const details = await readPackDetails(packSlugToRead(status, target), target.packName);
  if (readId === latestReadId) shownDetails.update(details);
}

function showLatestPacks(): void {
  if (requestedPackNames.has(openPackPageTarget()?.packName ?? '')) return;
  shownPacks.update({ status: snapshot(packsSnapshot()) });
  void refreshDetails();
}

async function runPageRequest(packName: string, busyText: string, request: () => Promise<PackRequestOutcome>): Promise<boolean> {
  requestedPackNames.add(packName);
  const isDone = await runPackRequest(packName, busyText, request);
  requestedPackNames.delete(packName);
  const isErrorOnPage = !isDone && openPackPageTarget()?.packName === packName && document.querySelector('.pack-page')?.checkVisibility() === true;
  if (isErrorOnPage) PAGE_ERROR_SOURCES.forEach((source) => { clearHeaderError(source); });
  showLatestPacks();
  return isDone;
}

function rereadDetails(): void {
  latestReadId += 1;
  shownDetails.update(null);
  showLatestPacks();
}

function pageView(): PackPageView | null {
  const target = openPackPageTarget();
  const { status } = shownPacks.read();
  if (target === null || status === null) return null;
  return packPageViewOf(status, target, shownDetails.read(), kindGlyphPath);
}

function isShownRequestDismissed(): boolean {
  const view = pageView();
  const dismissed = dismissedRequest.read();
  return view?.step === 'approve' && dismissed?.packName === view.packName && dismissed.fingerprint === view.fingerprint;
}

function pageStatus(): ReturnType<PackPageProps['status']> {
  const requestStatus = packRequestStatusOf(openPackPageTarget()?.packName ?? '');
  if (requestStatus) return requestStatus;
  const readError = pageView()?.readError ?? null;
  if (readError !== null) return { tone: 'error', text: readError };
  return { tone: null, text: isShownRequestDismissed() ? DISMISSED_TEXT : '' };
}

async function outcomeOf(action: Promise<ActionResult>): Promise<PackRequestOutcome> {
  const actionOutcome = await action;
  return actionOutcome.ok ? { ok: true } : { ok: false, error: actionOutcome.error.message };
}

function install(): void {
  const view = pageView();
  const slug = view?.sourceSlug;
  if (!view || !slug || view.fingerprint === null) return;
  const { fingerprint, packName, warnings } = view;
  void runPageRequest(packName, `Installing ${packName}`, async () => {
    const enabled = await outcomeOf(packSourceEnableAction({ slug, pack: packName, isEnabled: true }));
    if (!enabled.ok) return enabled;
    const installedRow = packsSnapshot()?.packs.find((row) => row.name === packName);
    const holdReason = installedRow ? installHoldReason(installedRow, { fingerprint, warnings }) : null;
    if (holdReason !== null) return { ok: false, error: holdReason };
    return installedRow?.state === 'approved' ? enabled : requestPackApproval(fingerprint, packName);
  });
}

function chooseTheme(themeId: string): void {
  setThemeId(themeId);
  applyTheme(themeId);
  reportTerminalColors();
}

function launch(launcherId: string): void {
  const view = pageView();
  const launcher = view?.setup?.launchers.find((candidate) => candidate.launcherId === launcherId);
  if (!view || !launcher) return;
  void runPageRequest(view.packName, `Starting ${launcher.label}`, async () => {
    const launched = await packLaunchAction({ pack: view.packName, launcherId });
    if (!launched.ok) return { ok: false, error: launched.error.message };
    if (launched.reply.type === 'add-session-result' && launched.reply.sessionId) revealAddedSession(launched.reply.sessionId);
    return { ok: true };
  });
}

function approve(): void {
  const view = pageView();
  if (!view || view.fingerprint === null) return;
  const { fingerprint, packName } = view;
  void runPageRequest(packName, `Approving ${packName}`, () => requestPackApproval(fingerprint, packName));
}

async function dismissRequest(packName: string, fingerprint: string | null): Promise<void> {
  dismissedRequest.update(null);
  const isDismissed = await runPageRequest(packName, `Dismissing the request for ${packName}`, () => requestDismissal(packName));
  if (isDismissed && openPackPageTarget()?.packName === packName) dismissedRequest.update({ packName, fingerprint });
}

function dismiss(): void {
  const view = pageView();
  if (view) void dismissRequest(view.packName, view.fingerprint);
}

async function removeFolder(dir: string, packName: string): Promise<void> {
  const isRemoved = await runPageRequest(packName, `Removing ${packName}`, () => outcomeOf(packFolderRemoveAction({ dir, packName })));
  if (isRemoved && openPackPageTarget()?.packName === packName) closePackPage();
}

function remove(): void {
  const view = pageView();
  if (!view || view.removal === null) return;
  const { packName, removal } = view;
  if (removal.kind === 'source') {
    void runPageRequest(packName, `Removing ${packName}`, () => outcomeOf(packSourceEnableAction({ slug: removal.slug, pack: packName, isEnabled: false })));
    return;
  }
  openConfirmDialog({
    title: `Remove ${packName}?`,
    message: `This deletes ${removal.dir} and every file in it. Glimmervoid did not install this folder, so nothing can put it back.`,
    confirmLabel: 'Remove folder',
    danger: true,
    onConfirm: () => { void removeFolder(removal.dir, packName); },
  });
}

const actions: PackPageActions = {
  back: closePackPage,
  install,
  approve,
  dismiss,
  readAgain: rereadDetails,
  openPanel: () => {
    const target = openPackPageTarget();
    if (target) openFirstPackPanel(target.packName);
  },
  remove,
  chooseTheme,
  launch,
};

export const packPageProps: PackPageProps = {
  view: pageView,
  isWaiting: () => shownPacks.read().status === null,
  status: pageStatus,
  shownThemeId: shownThemeId.read,
  requestSettings,
  actions,
};

onPackPageChanged(() => {
  dismissedRequest.update(null);
  rereadDetails();
});
onPacksStatusReceived(() => {
  if (shownDetails.peek()?.error) void refreshDetails();
});
onThemeShown(() => { shownThemeId.update(currentThemeColors().id); });
watchPacksCollection(showLatestPacks);
void refreshDetails();
