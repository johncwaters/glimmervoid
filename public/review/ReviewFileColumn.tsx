import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SessionReviewAgent } from '#shared/contracts/session-review.ts';
import { CHECK_STATUS_WORDS } from '#shared/contracts/verification.ts';
import { shortSha } from '#shared/git-text.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { Message } from '../ui/Message.tsx';
import { metaLineOf } from '../meta-line-core.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { Select } from '../ui/Select.tsx';
import {
  REVIEW_SCOPES,
  STATUS_NAME_BY_LETTER,
  fileReadStateOf,
  groupReaderFiles,
  readerStateOf,
  reviewerFindingLabel,
  reviewHandbackText,
  reviewerStatusText,
} from './review-reader-core.ts';
import type { ReaderFile, ReviewScope } from './review-reader-core.ts';
import type { SessionReview } from './review-store.ts';
import { sendReviewFindings } from './review-store.ts';


interface ReviewFileColumnProps {
  review: SessionReview | null;
  selectedPath: string | null;
  scope: ReviewScope;
  columnRef: (element: HTMLDivElement) => void;
  onSelectScope: (scope: ReviewScope) => void;
  onSelectFile: (path: string) => void;
  onOpenFileByPath: (path: string) => void;
  onReload: () => void;
  onRunReviewer: (sessionId: string, agent?: SessionReviewAgent) => void;
  onDismissOffer: (sessionId: string) => void;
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
      <p class="review-reader-group">{metaLineOf([props.groupName, String(props.files.length)])}</p>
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
            {run().status === 'running' ? 'Checks running' : metaLineOf(['Checks', run().status])}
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

function ReviewOfferBanner(props: {
  review: SessionReview;
  onRunReviewer: (sessionId: string, agent?: SessionReviewAgent) => void;
  onDismissOffer: (sessionId: string) => void;
}): JSX.Element {
  return (
    <Show when={props.review.reviewOffer}>
      {(offer) => (
        <section class="review-offer-banner" aria-label="Cross-lab review offer">
          <span class="review-offer-copy">{`${offer().codeLines} code lines changed.`}</span>
          <div class="review-offer-actions">
            <Button
              variant="primary"
              size="small"
              label={offer().label}
              action="accept-review-offer"
              onClick={() => props.onRunReviewer(props.review.sessionId, offer().agent)}
            />
            <Button
              variant="quiet"
              size="small"
              label="Dismiss"
              action="dismiss-review-offer"
              onClick={() => props.onDismissOffer(props.review.sessionId)}
            />
          </div>
        </section>
      )}
    </Show>
  );
}

function ReviewFindingsSend(props: { review: SessionReview; startedAt: number }): JSX.Element {
  return (
    <div class="review-findings-send">
      <Show
        when={props.review.canSendFindings}
        fallback={<span class="review-findings-unavailable">This machine needs a newer Glimmervoid to send findings to its agent.</span>}
      >
        <Button
          variant={props.review.reviewHandback === null ? 'primary' : 'secondary'}
          size="small"
          label="Send to agent"
          action="send-review-findings"
          onClick={() => sendReviewFindings(props.review.sessionId, props.startedAt)}
        />
        <span class="review-findings-handback" data-status={props.review.reviewHandback?.status}>
          {reviewHandbackText(props.review.reviewHandback)}
        </span>
      </Show>
    </div>
  );
}

function ReviewReviewerSection(props: {
  review: SessionReview;
  onRunReviewer: (sessionId: string, agent?: SessionReviewAgent) => void;
  onDismissOffer: (sessionId: string) => void;
  onOpenFileByPath: (path: string) => void;
}): JSX.Element {
  const reviewerResult = () => props.review.reviewerResult;
  return (
    <>
      <div class="review-reviewer-header">
        <p class="review-reader-group">Reviewer</p>
        <Button
          variant="secondary"
          size="small"
          label="Review"
          disabled={reviewerResult()?.status === 'running'}
          onClick={() => props.onRunReviewer(props.review.sessionId)}
        />
        <span class="review-reviewer-status">{reviewerStatusText(reviewerResult())}</span>
      </div>
      <ReviewOfferBanner review={props.review} onRunReviewer={props.onRunReviewer} onDismissOffer={props.onDismissOffer} />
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
                      <span class="review-look-severity" data-severity={finding.severity}>{finding.severity}</span>
                      <span class="review-look-location"><bdi dir="ltr">{reviewerFindingLabel(finding)}</bdi></span>
                      <span class="review-look-detail">{finding.body}</span>
                    </Pressable>
                  )}
                </For>
              </ul>
              <ReviewFindingsSend review={props.review} startedAt={done().startedAt} />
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
  onRunReviewer: (sessionId: string, agent?: SessionReviewAgent) => void;
  onDismissOffer: (sessionId: string) => void;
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
      <ReviewReviewerSection review={props.review} onRunReviewer={props.onRunReviewer} onDismissOffer={props.onDismissOffer} onOpenFileByPath={props.onOpenFileByPath} />
      <div class="review-scope">
        <Select size="small" label="Which changes to list" options={REVIEW_SCOPES} value={props.scope} onChange={props.onSelectScope} />
      </div>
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
        <p class="review-reader-group">{metaLineOf(['Commits', String(props.review.commits.length)])}</p>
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
      <Show when={props.review} fallback={<EmptyState variant="centered" text="No session selected." />}>
        {(review) => (
          <Show
            when={!review().diffError}
            fallback={
              <>
                <Message tone="error" text={review().diffError} />
                <div class="review-reload"><Button variant="secondary" size="small" label="Reload changes" onClick={() => props.onReload()} /></div>
              </>
            }
          >
            <Show
              when={!review().isEmpty && review().files.length > 0}
              fallback={<EmptyState variant="centered" text={review().sentence} />}
            >
              <ReviewBodyGroups
                review={review()}
                selectedPath={props.selectedPath}
                scope={props.scope}
                onSelectScope={props.onSelectScope}
                onSelectFile={props.onSelectFile}
                onOpenFileByPath={props.onOpenFileByPath}
                onRunReviewer={props.onRunReviewer}
                onDismissOffer={props.onDismissOffer}
              />
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}
