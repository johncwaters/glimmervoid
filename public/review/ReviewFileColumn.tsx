import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CHECK_STATUS_WORDS } from '#shared/contracts/verification.ts';
import { shortSha } from '#shared/git-text.ts';
import { Pressable } from '../ui/Pressable.tsx';
import {
  REVIEW_SCOPES,
  STATUS_NAME_BY_LETTER,
  fileReadStateOf,
  groupReaderFiles,
  readerStateOf,
  reviewerFindingLabel,
  reviewerStatusText,
} from './review-reader-core.ts';
import type { ReaderFile, ReviewScope } from './review-reader-core.ts';
import type { SessionReview } from './review-store.ts';

const MIDDLE_DOT = String.fromCharCode(183);

interface ReviewFileColumnProps {
  review: SessionReview | null;
  selectedPath: string | null;
  scope: ReviewScope;
  columnRef: (element: HTMLDivElement) => void;
  onSelectScope: (scope: ReviewScope) => void;
  onSelectFile: (path: string) => void;
  onOpenFileByPath: (path: string) => void;
  onReload: () => void;
  onRunReviewer: (sessionId: string) => void;
}

function ReviewFileCounts(props: { file: ReaderFile }): JSX.Element {
  return (
    <span class="review-file-counts">
      <Show
        when={!props.file.binary && !props.file.isTooLarge}
        fallback={<span class="review-bin">{props.file.binary ? 'bin' : 'big'}</span>}
      >
        <span class="review-add">{`+${props.file.added}`}</span>
        <span class="review-del">{`-${props.file.removed}`}</span>
      </Show>
    </span>
  );
}

function ReviewFileGroup(props: {
  groupName: string;
  files: readonly ReaderFile[];
  viewedHashByPath: Readonly<Record<string, string | null>>;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
}): JSX.Element {
  return (
    <Show when={props.files.length > 0}>
      <p class="review-reader-group">{`${props.groupName} ${MIDDLE_DOT} ${props.files.length}`}</p>
      <ul class="review-reader-file-list" aria-label={props.groupName}>
        <For each={props.files}>
          {(file) => {
            const readState = createMemo(() => fileReadStateOf(file, props.viewedHashByPath));
            return (
              <Pressable
                class="review-reader-file"
                data-path={file.path}
                data-status={file.status}
                data-generated={file.isGenerated ? '' : undefined}
                data-read-state={readState()}
                role="listitem"
                aria-current={file.path === props.selectedPath ? 'true' : 'false'}
                onClick={() => props.onSelectFile(file.path)}
              >
                <span class="review-file-status" role="img" aria-label={STATUS_NAME_BY_LETTER[file.status]}>{file.status}</span>
                <span class="review-file-name">
                  <span class="review-file-path">{file.path}</span>
                  <Show when={readState() === 'changed-again'}>
                    <span class="review-changed-again">changed again</span>
                  </Show>
                </span>
                <ReviewFileCounts file={file} />
              </Pressable>
            );
          }}
        </For>
      </ul>
    </Show>
  );
}

function ReviewChecksSection(props: { review: SessionReview }): JSX.Element {
  return (
    <Show when={props.review.verification}>
      {(run) => (
        <>
          <p class="review-reader-group">
            {run().status === 'running' ? 'Checks running' : `Checks ${MIDDLE_DOT} ${run().status}`}
          </p>
          <ul class="review-reader-check-list" aria-label="Checks">
            <For each={run().checks}>
              {(check) => (
                <>
                  <li class="review-reader-check" data-status={check.status}>
                    <span class="review-check-id">{check.doneLineText ?? check.id}</span>
                    <span class="review-check-status">{CHECK_STATUS_WORDS[check.status]}</span>
                  </li>
                  <Show when={check.status !== 'pass' && check.outputTail.trim()}>
                    <pre class="review-check-output">{check.outputTail}</pre>
                  </Show>
                </>
              )}
            </For>
          </ul>
        </>
      )}
    </Show>
  );
}

function ReviewReviewerSection(props: {
  review: SessionReview;
  onRunReviewer: (sessionId: string) => void;
  onOpenFileByPath: (path: string) => void;
}): JSX.Element {
  const reviewerResult = () => props.review.reviewerResult;
  return (
    <>
      <div class="review-reviewer-header">
        <p class="review-reader-group">Reviewer</p>
        <Pressable
          class="review-run-reviewer"
          text="Review"
          disabled={reviewerResult()?.status === 'running'}
          onClick={() => props.onRunReviewer(props.review.sessionId)}
        />
        <span class="review-reviewer-status">{reviewerStatusText(reviewerResult())}</span>
      </div>
      <Show when={reviewerResult()?.status === 'done' ? reviewerResult() : null}>
        {(done) => (
          <>
            <Show when={done().summary.trim()}>
              <p class="review-look-text">{done().summary}</p>
            </Show>
            <Show when={done().findings.length > 0}>
              <ul class="review-look-list" aria-label="Reviewer findings">
                <For each={done().findings}>
                  {(finding) => (
                    <Pressable
                      class="review-look-line"
                      data-severity={finding.severity}
                      onClick={() => props.onOpenFileByPath(finding.path)}
                    >
                      {reviewerFindingLabel(finding)}
                      <span class="review-look-detail">{finding.body}</span>
                    </Pressable>
                  )}
                </For>
              </ul>
            </Show>
          </>
        )}
      </Show>
    </>
  );
}

function ReviewBodyGroups(props: {
  review: SessionReview;
  selectedPath: string | null;
  scope: ReviewScope;
  onSelectScope: (scope: ReviewScope) => void;
  onSelectFile: (path: string) => void;
  onOpenFileByPath: (path: string) => void;
  onRunReviewer: (sessionId: string) => void;
}): JSX.Element {
  const viewedHashByPath = () => props.review.reviewState?.viewedHashByPath ?? {};
  const grouped = createMemo(() => groupReaderFiles(props.review.files, viewedHashByPath(), props.scope));
  const readerState = createMemo(() =>
    readerStateOf({
      hasDiffError: false,
      isEmpty: props.review.isEmpty,
      fileCount: props.review.files.length,
      unviewedCount: grouped().newFiles.length + grouped().generatedFiles.length,
    }),
  );

  return (
    <>
      <Show when={props.review.statusLine}>
        {(statusLine) => <p class="review-reader-status">{statusLine()}</p>}
      </Show>
      <ReviewChecksSection review={props.review} />
      <ReviewReviewerSection
        review={props.review}
        onRunReviewer={props.onRunReviewer}
        onOpenFileByPath={props.onOpenFileByPath}
      />
      <select
        class="review-scope"
        aria-label="Which changes to list"
        value={props.scope}
        onChange={(event) => props.onSelectScope(event.currentTarget.value === 'since-last-review' ? 'since-last-review' : 'all')}
      >
        <For each={REVIEW_SCOPES}>
          {(item) => <option value={item.scope} selected={item.scope === props.scope}>{item.label}</option>}
        </For>
      </select>
      <Show when={props.review.totals.files > 0}>
        <p class="review-reader-totals">
          <span class="review-stat-files">{`${props.review.totals.files} file${props.review.totals.files === 1 ? '' : 's'}`}</span>
          <span class="review-add">{`+${props.review.totals.added}`}</span>
          <span class="review-del">{`-${props.review.totals.removed}`}</span>
        </p>
      </Show>
      <Show when={readerState() === 'caught-up'}>
        <p class="review-caught-up">Caught up: you have viewed every changed file.</p>
      </Show>
      <ReviewFileGroup
        groupName="New"
        files={grouped().newFiles}
        viewedHashByPath={viewedHashByPath()}
        selectedPath={props.selectedPath}
        onSelectFile={props.onSelectFile}
      />
      <ReviewFileGroup
        groupName="Viewed"
        files={grouped().viewedFiles}
        viewedHashByPath={viewedHashByPath()}
        selectedPath={props.selectedPath}
        onSelectFile={props.onSelectFile}
      />
      <ReviewFileGroup
        groupName="Generated"
        files={grouped().generatedFiles}
        viewedHashByPath={viewedHashByPath()}
        selectedPath={props.selectedPath}
        onSelectFile={props.onSelectFile}
      />
      <Show when={props.review.commits.length > 0}>
        <p class="review-reader-group">{`Commits ${MIDDLE_DOT} ${props.review.commits.length}`}</p>
        <ul class="review-reader-commit-list" aria-label="Commits">
          <For each={props.review.commits}>
            {(commit) => (
              <li class="review-reader-commit">
                <span class="review-commit-sha">{shortSha(commit.sha)}</span>
                <span class="review-commit-subject">{commit.subject}</span>
                <span class="review-commit-signature">{commit.isSigned ? 'Signed' : 'Unsigned'}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </>
  );
}

export function ReviewFileColumn(props: ReviewFileColumnProps): JSX.Element {
  return (
    <div ref={props.columnRef} class="review-reader-files">
      <Show when={props.review} fallback={<p class="review-empty-title">No session selected</p>}>
        {(review) => (
          <Show
            when={!review().diffError}
            fallback={
              <>
                <p class="review-diff-error">{review().diffError}</p>
                <Pressable class="review-reload" text="Reload changes" onClick={() => props.onReload()} />
              </>
            }
          >
            <Show
              when={!review().isEmpty && review().files.length > 0}
              fallback={<p class="review-empty-title">{review().sentence}</p>}
            >
              <ReviewBodyGroups
                review={review()}
                selectedPath={props.selectedPath}
                scope={props.scope}
                onSelectScope={props.onSelectScope}
                onSelectFile={props.onSelectFile}
                onOpenFileByPath={props.onOpenFileByPath}
                onRunReviewer={props.onRunReviewer}
              />
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}
