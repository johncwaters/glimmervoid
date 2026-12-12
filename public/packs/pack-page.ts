import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import packFolderRemoveAction from '../state/actions/pack-folder-remove.ts';
import packSourceEnableAction from '../state/actions/pack-source-enable.ts';
import { onPacksStatusReceived, packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import type { ActionResult } from '../state/define-action.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { PackPageActions, PackPageProps } from './PackPage.tsx';
import { kindGlyphPath, packRequestStatusOf, requestDismissal, requestPackApproval, runPackRequest } from './pack-approval-content.ts';
import type { PackRequestOutcome } from './pack-approval-content.ts';
import { packPageViewOf, packSlugToRead } from './pack-page-core.ts';
import type { PackDetails, PackPageView } from './pack-page-core.ts';
import { closePackPage, onPackPageChanged, openPackPageTarget } from './pack-page-store.ts';
import { requestSettings } from './pack-settings-view.ts';
import { openFirstPackPanel } from './pack-views.ts';

const shownPacks = createSyncedSignal({ status: packsSnapshot() });
const shownDetails = createSyncedSignal<PackDetails | null>(null);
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

function rereadDetails(): void {
  shownDetails.update(null);
  void refreshDetails();
}

function pageView(): PackPageView | null {
  const target = openPackPageTarget();
  const { status } = shownPacks.read();
  if (target === null || status === null) return null;
  return packPageViewOf(status, target, shownDetails.read(), kindGlyphPath);
}

function pageStatus(): ReturnType<PackPageProps['status']> {
  const requestStatus = packRequestStatusOf(openPackPageTarget()?.packName ?? '');
  if (requestStatus) return requestStatus;
  const readError = pageView()?.readError ?? null;
  return readError === null ? { tone: null, text: '' } : { tone: 'error', text: readError };
}

async function outcomeOf(action: Promise<ActionResult>): Promise<PackRequestOutcome> {
  const actionOutcome = await action;
  return actionOutcome.ok ? { ok: true } : { ok: false, error: actionOutcome.error.message };
}

function install(): void {
  const view = pageView();
  const slug = view?.sourceSlug;
  if (!view || !slug) return;
  void runPackRequest(view.packName, `Installing ${view.packName}`, () => outcomeOf(packSourceEnableAction({ slug, pack: view.packName, isEnabled: true })));
}

function approve(): void {
  const view = pageView();
  if (!view || view.fingerprint === null) return;
  const { fingerprint, packName } = view;
  void runPackRequest(packName, `Approving ${packName}`, () => requestPackApproval(fingerprint, packName));
}

function dismiss(): void {
  const view = pageView();
  if (!view) return;
  void runPackRequest(view.packName, `Dismissing the request for ${view.packName}`, () => requestDismissal(view.packName));
}

async function removeFolder(dir: string, packName: string): Promise<void> {
  const isRemoved = await runPackRequest(packName, `Removing ${packName}`, () => outcomeOf(packFolderRemoveAction({ dir, packName })));
  if (isRemoved && openPackPageTarget()?.packName === packName) closePackPage();
}

function remove(): void {
  const view = pageView();
  if (!view || view.removal === null) return;
  const { packName, removal } = view;
  if (removal.kind === 'source') {
    void runPackRequest(packName, `Removing ${packName}`, () => outcomeOf(packSourceEnableAction({ slug: removal.slug, pack: packName, isEnabled: false })));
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
};

export const packPageProps: PackPageProps = {
  view: pageView,
  isWaiting: () => shownPacks.read().status === null,
  status: pageStatus,
  requestSettings,
  actions,
};

onPackPageChanged(rereadDetails);
onPacksStatusReceived(() => {
  if (shownDetails.peek()?.error) void refreshDetails();
});
watchPacksCollection(() => {
  shownPacks.update({ status: packsSnapshot() });
  void refreshDetails();
});
void refreshDetails();
