import { openConfirmDialog } from '../session-card/modal.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { ViewModule } from '../view-registry-core.ts';
import packFolderRemoveAction from '../state/actions/pack-folder-remove.ts';
import packSourceAddAction from '../state/actions/pack-source-add.ts';
import packSourceEnableAction from '../state/actions/pack-source-enable.ts';
import packSourceRemoveAction from '../state/actions/pack-source-remove.ts';
import packSourceUpdateAction from '../state/actions/pack-source-update.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import type { ActionResult } from '../state/define-action.ts';
import { kindGlyphPath, openPackDetail } from './pack-approval-content.ts';
import { openFirstPackPanel } from './pack-views.ts';
import { ADD_SOURCE_STATUS_KEY, hasSourceError, packsCatalogViewOf, statusLineViewOf } from './packs-catalog-core.ts';
import type { CatalogActionHandlers, CatalogCommand, PacksCatalogView, SourceRequest, SourceStatus } from './packs-catalog-core.ts';
import { mountPacksCatalog } from './PacksCatalog.tsx';
import './packs-catalog.css';

const sourceStatusByKey = createSyncedSignal<ReadonlyMap<string, SourceStatus>>(new Map());
const draftSourceUrl = createSyncedSignal('');
const searchText = createSyncedSignal('');
const isSourcesOpen = createSyncedSignal(hasSourceError(packsSnapshot()));
const shownPacks = createSyncedSignal({ status: packsSnapshot() });
let catalogHost: HTMLElement | null = null;

function showSourceStatus(statusKey: string, status: SourceStatus): void {
  sourceStatusByKey.update((previous) => new Map(previous).set(statusKey, status));
}

function clearSourceStatus(statusKey: string): void {
  sourceStatusByKey.update((previous) => new Map([...previous].filter(([shownKey]) => shownKey !== statusKey)));
}

function isSourceBusy(statusKey: string | null): boolean {
  if (statusKey === null) return false;
  return sourceStatusByKey.read().get(statusKey)?.tone === 'busy';
}

async function runSourceRequest(request: SourceRequest): Promise<ActionResult> {
  if (request.type === 'pack-folder-remove') return packFolderRemoveAction({ dir: request.dir, packName: request.packName });
  if (request.type === 'pack-source-remove') return packSourceRemoveAction({ slug: request.slug });
  if (request.type === 'pack-source-enable') return packSourceEnableAction({ slug: request.slug, pack: request.pack, isEnabled: request.isEnabled });
  if (request.type === 'pack-source-update') return packSourceUpdateAction({ slug: request.slug });
  return packSourceAddAction({ url: request.url });
}

async function changeSource(statusKey: string, request: SourceRequest): Promise<void> {
  showSourceStatus(statusKey, { tone: 'busy', text: 'Working' });
  const outcome = await runSourceRequest(request);
  if (!outcome.ok) {
    showSourceStatus(statusKey, { tone: 'error', text: outcome.error.message });
    return;
  }
  if (request.type === 'pack-source-add') draftSourceUrl.update('');
  if (request.type === 'pack-source-enable') {
    clearSourceStatus(statusKey);
    return;
  }
  const replyText = outcome.reply.type === 'pack-source-result' ? outcome.reply.text : undefined;
  showSourceStatus(statusKey, { tone: 'ok', text: replyText ?? 'Done' });
}

function confirmFolderRemoval(statusKey: string, dir: string, packName: string): void {
  openConfirmDialog({
    title: `Remove ${packName}?`,
    message: `This deletes ${dir} and every file in it. Glimmervoid did not install this folder, so nothing can put it back.`,
    confirmLabel: 'Remove folder',
    danger: true,
    onConfirm: () => { void changeSource(statusKey, { type: 'pack-folder-remove', dir, packName }); },
  });
}

function runCommand(command: CatalogCommand): void {
  if (command.type === 'open-detail') {
    openPackDetail(command.packName);
    return;
  }
  if (command.type === 'open-panel') {
    openFirstPackPanel(command.packName);
    return;
  }
  if (command.type === 'confirm-folder-removal') {
    confirmFolderRemoval(command.statusKey, command.dir, command.packName);
    return;
  }
  void changeSource(command.statusKey, command.request);
}

function addSource(): void {
  const url = draftSourceUrl.peek().trim();
  if (url === '' || isSourceBusy(ADD_SOURCE_STATUS_KEY)) return;
  void changeSource(ADD_SOURCE_STATUS_KEY, { type: 'pack-source-add', url });
}

function addSourceOnEnter(key: string): void {
  if (key !== 'Enter') return;
  addSource();
}

const catalogHandlers: CatalogActionHandlers = {
  statusLineOf: (statusKey) => statusLineViewOf(sourceStatusByKey.read().get(statusKey)),
  isBusy: isSourceBusy,
  runCommand,
};

function catalogView(): PacksCatalogView | null {
  const status = shownPacks.read().status;
  if (status === null) return null;
  return packsCatalogViewOf(status, searchText.read(), kindGlyphPath);
}

watchPacksCollection(() => {
  const status = packsSnapshot();
  shownPacks.update({ status });
  if (hasSourceError(status)) isSourcesOpen.update(true);
});

function mountPacksView(parent: HTMLElement): void {
  if (catalogHost?.isConnected) return;
  catalogHost = mountPacksCatalog({
    view: catalogView,
    searchText: searchText.read,
    draftSourceUrl: draftSourceUrl.read,
    isSourcesOpen: isSourcesOpen.read,
    handlers: catalogHandlers,
    onSearchInput: (text) => { searchText.update(text); },
    onSourcesToggle: (isOpen) => { isSourcesOpen.update(isOpen); },
    onDraftSourceUrlInput: (url) => { draftSourceUrl.update(url); },
    onDraftSourceUrlKeyDown: addSourceOnEnter,
    onAddSource: addSource,
  });
  parent.append(catalogHost);
}

export const view: ViewModule<HTMLElement> = { mount: mountPacksView };
