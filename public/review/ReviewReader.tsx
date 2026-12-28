import { createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { isRealInputOwningKey } from '../dom-helpers.ts';
import type { ButtonStyle, SessionPage, SessionPagePlacement } from '../page-registry.ts';
import { announceSessionPageChange } from '../page-registry.ts';
import { CHANGES_ICON_PATH } from '../svg-dom.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { preloadDiffRenderer } from './diff-view.ts';
import { ReviewDiffPane } from './ReviewDiffPane.tsx';
import { ReviewFileColumn } from './ReviewFileColumn.tsx';
import {
  effectiveDiffLayout,
  findReaderFile,
  listedReaderFilesOf,
  navigationStepForKey,
  settledReaderPathOf,
  stepReaderFile,
} from './review-reader-core.ts';
import type { DiffLayout, ReviewScope } from './review-reader-core.ts';
import {
  dismissReviewOffer,
  onReviewChange,
  reloadReview,
  reviewDiffLayoutPref,
  reviewOf,
  runSessionReview,
  syncWatch,
  watchReviewSurface,
} from './review-store.ts';
import { getSelectedId, onSelectionChange } from './selection.ts';

const CHANGES_PAGE_ID = 'changes';

interface MountedReaderState {
  root: HTMLElement;
  placement: SessionPagePlacement;
  selectedPath: ReturnType<typeof createSyncedSignal<string | null>>;
  requestedPath: ReturnType<typeof createSyncedSignal<string | null>>;
  dispose: () => void;
}

let activeMount: MountedReaderState | null = null;

function announceLevel(sessionId: string | null): void {
  if (sessionId) announceSessionPageChange(CHANGES_PAGE_ID, sessionId);
}

function ReviewReader(props: {
  rootElement: HTMLElement;
  placement: SessionPagePlacement;
  selectedPath: ReturnType<typeof createSyncedSignal<string | null>>;
  requestedPath: ReturnType<typeof createSyncedSignal<string | null>>;
}): JSX.Element {
  let fileColumnElement: HTMLDivElement | undefined;
  let diffElement: HTMLDivElement | undefined;

  const [sessionId, setSessionId] = createSignal<string | null>(getSelectedId());
  const [reviewVersion, setReviewVersion] = createSignal(0);
  const [scope, setScope] = createSignal<ReviewScope>('all');
  const [diffWidthPx, setDiffWidthPx] = createSignal(0);

  const review = createMemo(() => {
    reviewVersion();
    const id = sessionId();
    return id ? reviewOf(id) : null;
  });

  const settled = createMemo(() => {
    const currentReview = review();
    if (!currentReview) return { selectedPath: null, consumedRequestedPath: false };
    return settledReaderPathOf(currentReview.files, props.requestedPath.read(), props.selectedPath.read(), props.placement);
  });

  const selectedPath = () => settled().selectedPath;
  const selectedFile = createMemo(() => {
    const currentReview = review();
    return currentReview ? findReaderFile(currentReview.files, selectedPath()) : null;
  });

  const selectFile = (path: string): void => {
    props.selectedPath.update(path);
    requestAnimationFrame(() => {
      fileColumnElement?.querySelector<HTMLElement>('.review-reader-file[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    });
    announceLevel(sessionId());
  };

  const openFileByPath = (openPath: string): void => {
    const file = findReaderFile(review()?.files ?? [], openPath);
    if (file) selectFile(file.path);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isRealInputOwningKey(event)) return;
    const step = navigationStepForKey(event.key);
    const currentReview = review();
    if (step === 0 || !currentReview) return;
    event.preventDefault();
    const listed = listedReaderFilesOf(currentReview.files, currentReview.reviewState?.viewedHashByPath ?? {}, scope());
    const nextPath = stepReaderFile(listed, selectedPath(), step);
    if (nextPath) selectFile(nextPath);
  };

  createEffect(
    () => ({ nextSettled: settled(), currentSessionId: sessionId() }),
    ({ nextSettled, currentSessionId }) => {
      if (nextSettled.consumedRequestedPath) props.requestedPath.update(null);
      const previousPath = props.selectedPath.peek();
      if (previousPath !== nextSettled.selectedPath) {
        props.selectedPath.update(nextSettled.selectedPath);
        if ((previousPath !== null) !== (nextSettled.selectedPath !== null)) announceLevel(currentSessionId);
      }
      props.rootElement.dataset.level = props.placement === 'screen' && nextSettled.selectedPath !== null ? 'diff' : 'list';
    },
  );

  onSettled(() => {
    const stopReview = onReviewChange((changedSessionId) => {
      if (changedSessionId === sessionId()) setReviewVersion((version) => version + 1);
    });
    const stopSelection = onSelectionChange(() => {
      props.selectedPath.update(null);
      setSessionId(getSelectedId());
      announceLevel(getSelectedId());
    });
    const unwatchSurface = watchReviewSurface(props.rootElement);
    props.rootElement.addEventListener('keydown', onKeyDown);
    const resizeObserver = new ResizeObserver(() => {
      const nextWidth = diffElement?.clientWidth ?? 0;
      const couldSplit = effectiveDiffLayout('split', diffWidthPx()) === 'split';
      if ((effectiveDiffLayout('split', nextWidth) === 'split') !== couldSplit) setDiffWidthPx(nextWidth);
    });
    if (diffElement) {
      setDiffWidthPx(diffElement.clientWidth);
      resizeObserver.observe(diffElement);
    }
    return () => {
      props.rootElement.removeEventListener('keydown', onKeyDown);
      unwatchSurface();
      stopReview();
      stopSelection();
      resizeObserver.disconnect();
    };
  });

  const chooseLayout = (layout: DiffLayout): void => { reviewDiffLayoutPref.write(layout); };

  return (
    <div class="review-reader-body">
      <ReviewFileColumn
        review={review()}
        selectedPath={selectedPath()}
        scope={scope()}
        columnRef={(element) => { fileColumnElement = element; }}
        onSelectScope={setScope}
        onSelectFile={selectFile}
        onOpenFileByPath={openFileByPath}
        onReload={() => reloadReview(sessionId())}
        onRunReviewer={runSessionReview}
        onDismissOffer={dismissReviewOffer}
      />
      <ReviewDiffPane
        sessionId={sessionId()}
        review={review()}
        latestFile={selectedFile()}
        chosenLayout={reviewDiffLayoutPref.read()}
        diffWidthPx={diffWidthPx()}
        diffRef={(element) => { diffElement = element; }}
        onChooseLayout={chooseLayout}
      />
    </div>
  );
}

function unmountReader(): void {
  if (!activeMount) return;
  const previous = activeMount;
  activeMount = null;
  previous.dispose();
  previous.root.remove();
}

function preloadQuietly(): void {
  void preloadDiffRenderer().catch(() => {});
}

function watchPageButton(pageButton: HTMLElement, style: ButtonStyle): void {
  if (style !== 'header') return;
  pageButton.addEventListener('pointerenter', preloadQuietly, { once: true });
  pageButton.addEventListener('focus', preloadQuietly, { once: true });
  watchReviewSurface(pageButton);
  new MutationObserver(syncWatch).observe(pageButton, { attributes: true, attributeFilter: ['data-slot-held'] });
}

onReviewChange((sessionId) => announceSessionPageChange(CHANGES_PAGE_ID, sessionId));

export const changesPage: SessionPage = {
  id: CHANGES_PAGE_ID,
  label: 'Changes',
  iconPath: CHANGES_ICON_PATH,
  isAvailableFor: (sessionId) => reviewOf(sessionId) !== null,
  hasUnreadFor: () => false,
  mount(host, sessionId, { placement, target }) {
    unmountReader();
    const root = document.createElement('section');
    root.className = 'review-reader';
    root.setAttribute('aria-label', 'Changes');
    root.tabIndex = -1;
    root.dataset.placement = placement;
    root.dataset.level = 'list';
    const selectedPath = createSyncedSignal<string | null>(null);
    const requestedPath = createSyncedSignal<string | null>(target);
    host.append(root);
    const dispose = mountIsland(root, () => (
      <ReviewReader
        rootElement={root}
        placement={placement}
        selectedPath={selectedPath}
        requestedPath={requestedPath}
      />
    ));
    activeMount = { root, placement, selectedPath, requestedPath, dispose };
    reloadReview(sessionId);
    if (placement === 'overlay') root.focus({ preventScroll: true });
  },
  unmount: unmountReader,
  canStepBack: () => activeMount?.placement === 'screen' && activeMount.selectedPath.peek() !== null,
  stepBack() {
    if (!activeMount || activeMount.selectedPath.peek() === null) return;
    activeMount.selectedPath.update(null);
    announceLevel(getSelectedId());
  },
  attachButton: watchPageButton,
};
