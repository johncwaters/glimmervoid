import { Show, createEffect, createMemo, createSignal, getOwner, onCleanup, runWithOwner } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { openDocEditor } from '../doc-editor/doc-editor.ts';
import sessionDocOpenAction from '../state/actions/session-doc-open.ts';
import type { ActionFailure } from '../state/define-action.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { Segmented } from '../ui/Segmented.tsx';
import type { DiffLineClick, MountedFileDiff } from './diff-view.ts';
import { mountFileDiff } from './diff-view.ts';
import { ReviewCommentThread } from './ReviewCommentThread.tsx';
import { ReviewDraftComposer } from './ReviewDraftComposer.tsx';
import {
  DIFF_LAYOUTS,
  DRAFT_ANNOTATION_KEY,
  TOO_LARGE_FILE_TEXT,
  buildReviewAnnotationPlan,
  createAnnotationRegistry,
  describeDocOpenFailure,
  diffMountKeyOf,
  effectiveDiffLayout,
  fileReadStateOf,
  isHoldingReviewFile,
  isSameDraftAnchor,
  isSameReviewTarget,
  lineTextAt,
  reviewErrorText,
} from './review-reader-core.ts';
import type { DiffLayout, HeldReviewFile, ReaderFile, ReviewDraftAnchor } from './review-reader-core.ts';
import { loadDiffFileContents, sendReviewRequest } from './review-store.ts';
import type { SessionReview } from './review-store.ts';

interface ReviewDiffPaneProps {
  sessionId: string | null;
  review: SessionReview | null;
  latestFile: ReaderFile | null;
  chosenLayout: DiffLayout;
  diffWidthPx: number;
  diffRef: (element: HTMLDivElement) => void;
  onChooseLayout: (layout: DiffLayout) => void;
}

export function ReviewDiffPane(props: ReviewDiffPaneProps): JSX.Element {
  const owner = getOwner();
  let diffElement: HTMLDivElement | undefined;
  let bodyElement: HTMLDivElement | undefined;
  let viewedCheckboxElement: HTMLInputElement | undefined;
  let composerTextElement: HTMLTextAreaElement | undefined;
  let composerMount: { element: HTMLDivElement; dispose: () => void } | undefined;
  let activeDiffRef: { mounted: Promise<MountedFileDiff | null> } | null = null;
  const annotations = createAnnotationRegistry<{ element: HTMLElement; dispose: () => void }>();

  const [heldFile, setHeldFile] = createSignal<HeldReviewFile | null>(null);
  const [draftAnchor, setDraftAnchor] = createSignal<ReviewDraftAnchor | null>(null);
  const [composerError, setComposerError] = createSignal('');
  const [diffNotice, setDiffNotice] = createSignal<string | null>(null);
  const [renderError, setRenderError] = createSignal<string | null>(null);
  const [docOpenPhase, setDocOpenPhase] = createSignal<'idle' | 'opening'>('idle');

  const isHolding = createMemo(() => isHoldingReviewFile(heldFile(), props.sessionId, props.latestFile));
  const activeFile = createMemo(() => {
    const held = heldFile();
    return isHolding() && held ? held.file : props.latestFile;
  });
  const hasShownLines = createMemo(() => {
    const file = activeFile();
    return file !== null && !file.binary && !file.isTooLarge;
  });
  const isWideEnoughForSplit = createMemo(() => effectiveDiffLayout('split', props.diffWidthPx) === 'split');
  const shownLayout = createMemo(() => effectiveDiffLayout(props.chosenLayout, props.diffWidthPx));

  const viewedHashByPath = () => props.review?.reviewState?.viewedHashByPath ?? {};
  const isViewed = createMemo(() => {
    const file = activeFile();
    return file !== null && fileReadStateOf(file, viewedHashByPath()) === 'viewed';
  });

  const cancelDraft = (): void => {
    setDraftAnchor(null);
    setComposerError('');
  };

  const ensureComposerHost = (): HTMLDivElement => {
    if (composerMount) return composerMount.element;
    const host = document.createElement('div');
    host.className = 'review-composer';
    const dispose = runWithOwner(owner, () =>
      mountIsland(host, () => (
        <ReviewDraftComposer
          anchor={draftAnchor}
          sessionId={() => props.sessionId}
          errorText={composerError}
          onError={setComposerError}
          onCancel={cancelDraft}
          textRef={(element) => { composerTextElement = element; }}
        />
      ), { lifecycleHost: diffElement }),
    ) ?? (() => {});
    composerMount = { element: host, dispose };
    return host;
  };

  const openDraft = (file: ReaderFile, click: DiffLineClick): void => {
    const nextAnchor: ReviewDraftAnchor = {
      path: file.path,
      side: click.side,
      line: click.line,
      lineText: lineTextAt(file.patch, click.side, click.line) ?? click.renderedText,
    };
    if (!isSameDraftAnchor(draftAnchor(), nextAnchor)) setComposerError('');
    setDraftAnchor(nextAnchor);
    requestAnimationFrame(() => composerTextElement?.focus());
  };

  const annotationPlan = createMemo(() =>
    buildReviewAnnotationPlan(
      props.sessionId,
      props.review?.files ?? [],
      props.review?.reviewState?.comments ?? [],
      activeFile(),
      draftAnchor(),
    ),
  );

  const annotationElementOf = (key: string): HTMLElement => {
    if (key === DRAFT_ANNOTATION_KEY) return ensureComposerHost();
    return annotations.resolve(key, (entry) => {
      const host = document.createElement('div');
      host.className = 'review-thread';
      host.dataset.status = entry.comment.status;
      const dispose = runWithOwner(owner, () =>
        mountIsland(
          host,
          () => <ReviewCommentThread sessionId={entry.sessionId} comment={entry.comment} isOutdated={entry.isOutdated} />,
          { lifecycleHost: diffElement },
        ),
      ) ?? (() => {});
      return { element: host, dispose };
    })?.element ?? document.createElement('div');
  };

  const mountSpec = createMemo(() => {
    const sessionId = props.sessionId;
    const file = activeFile();
    if (!sessionId || !file || !props.review) return null;
    return {
      key: diffMountKeyOf(sessionId, file, props.chosenLayout, isWideEnoughForSplit()),
      sessionId,
      file,
      layout: shownLayout(),
      hasLines: hasShownLines(),
    };
  }, { equals: (left, right) => left?.key === right?.key });

  createEffect(
    () => ({ path: activeFile()?.path ?? null, draftPath: draftAnchor()?.path ?? null }),
    (next, previous) => {
      if (next.path !== previous?.path && diffElement) diffElement.scrollTop = 0;
      if (next.draftPath && next.draftPath !== next.path) setDraftAnchor(null);
    },
  );

  createEffect(
    () => ({ path: activeFile()?.path ?? null, viewed: isViewed() }),
    ({ viewed }) => {
      if (viewedCheckboxElement) viewedCheckboxElement.checked = viewed;
    },
  );

  createEffect(annotationPlan, (plan) => {
    const nextAnnotations = annotations.sync(plan);
    const targetRef = activeDiffRef;
    void targetRef?.mounted.then((mounted) => {
      if (activeDiffRef === targetRef) mounted?.setAnnotations(nextAnnotations);
    });
  });

  createEffect(mountSpec, (spec) => {
    setDiffNotice(null);
    setRenderError(null);
    if (!spec) {
      setHeldFile(null);
      activeDiffRef = null;
      return;
    }
    setHeldFile({ sessionId: spec.sessionId, file: spec.file });
    if (!spec.hasLines || !bodyElement) {
      activeDiffRef = null;
      return;
    }
    const host = bodyElement;
    host.replaceChildren();
    const abortController = new AbortController();
    const mounted = mountFileDiff(host, {
      patch: spec.file.patch,
      layout: spec.layout,
      annotations: annotations.currentAnnotations(),
      loadContents: () => loadDiffFileContents(spec.sessionId, spec.file),
      onLoadError: (message) => {
        if (!abortController.signal.aborted) setDiffNotice(`Could not show the hidden lines: ${message}`);
      },
      renderAnnotation: annotationElementOf,
      onLineClick: (click) => openDraft(spec.file, click),
    }).then(
      (instance) => {
        if (!abortController.signal.aborted) return instance;
        instance.destroy();
        return null;
      },
      (error: unknown) => {
        if (!abortController.signal.aborted) setRenderError(`Could not show this diff: ${reviewErrorText(error)}`);
        return null;
      },
    );
    activeDiffRef = { mounted };
    return () => {
      abortController.abort();
      activeDiffRef = null;
      void mounted.then((instance) => instance?.destroy());
    };
  });

  onCleanup(() => {
    annotations.disposeAll();
    composerMount?.dispose();
    composerMount = undefined;
  });

  const onToggleViewed = (event: Event & { currentTarget: HTMLInputElement }): void => {
    const sessionId = props.sessionId;
    const file = activeFile();
    if (!sessionId || !file) return;
    const checkbox = event.currentTarget;
    void sendReviewRequest('review-mark-viewed', {
      id: sessionId,
      path: file.path,
      contentHash: file.contentHash,
      isViewed: checkbox.checked,
    }).then((error) => {
      if (!isSameReviewTarget(props.sessionId, activeFile()?.path, sessionId, file.path)) return;
      setDiffNotice(error ? `Could not mark the file: ${error}` : null);
      if (error) checkbox.checked = isViewed();
    });
  };

  const onEditFile = (): void => {
    const sessionId = props.sessionId;
    const file = activeFile();
    if (!sessionId || !file) return;
    setDocOpenPhase('opening');
    const describeFailure = (failure: ActionFailure): string => describeDocOpenFailure(file.path, failure);
    void sessionDocOpenAction({ id: sessionId, path: file.path, describeFailure }).then((outcome) => {
      setDocOpenPhase('idle');
      if (!isSameReviewTarget(props.sessionId, activeFile()?.path, sessionId, file.path)) return;
      if (outcome.ok) return openDocEditor(sessionId);
      setDiffNotice(describeFailure(outcome));
    });
  };

  return (
    <div
      ref={(element) => {
        diffElement = element;
        props.diffRef(element);
      }}
      class="review-reader-diff"
      data-path={activeFile()?.path}
    >
      <Show when={activeFile() && props.sessionId && props.review ? activeFile() : null}>
        {(file) => (
          <>
            <div class="review-reader-diff-head">
              <span class="review-file-path">{file().path}</span>
              <span class="review-file-counts">
                <Show
                  when={!file().binary && !file().isTooLarge}
                  fallback={<span class="review-bin">{file().binary ? 'bin' : 'big'}</span>}
                >
                  <span class="review-add">{`+${file().added}`}</span>
                  <span class="review-del">{`-${file().removed}`}</span>
                </Show>
              </span>
              <Show when={isWideEnoughForSplit() && file().status !== 'A' && file().status !== 'D' && hasShownLines()}>
                <Segmented
                  label="Diff layout"
                  size="small"
                  options={DIFF_LAYOUTS}
                  value={shownLayout()}
                  onChange={props.onChooseLayout}
                />
              </Show>
              <Show when={file().status !== 'D' && !file().binary}>
                <Pressable class="review-edit-file" text="Edit" disabled={docOpenPhase() === 'opening'} onClick={onEditFile} />
              </Show>
              <label class="review-viewed">
                <input
                  ref={(element) => { viewedCheckboxElement = element; }}
                  type="checkbox"
                  checked={isViewed()}
                  onChange={onToggleViewed}
                />
                Viewed
              </label>
            </div>
            <div class="review-update" hidden={!isHolding()}>
              <span class="review-update-text">The agent changed this file since you opened it.</span>
              <Pressable class="review-show-update" text="Show update" onClick={() => setHeldFile(null)} />
            </div>
            <p class="review-diff-error" hidden={diffNotice() === null}>{diffNotice() ?? ''}</p>
            <Show
              when={hasShownLines()}
              fallback={<div class="review-file-binary">{file().binary ? 'Binary file not shown' : TOO_LARGE_FILE_TEXT}</div>}
            >
              <Show when={renderError()}>
                {(errorMessage) => <div class="review-diff-body"><p class="review-diff-error">{errorMessage()}</p></div>}
              </Show>
              <div
                ref={(element) => { bodyElement = element; }}
                class="review-diff-body"
                hidden={renderError() !== null}
              />
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
