import type { ReviewComment, ReviewState } from '#shared/contracts/review-state.ts';
import type { ReviewHandback, SessionReviewResult } from '#shared/contracts/session-review.ts';
import { STATES } from '#shared/states.ts';
import type { DiffFile } from '#shared/unified-diff.ts';
import { parseUnifiedDiff } from '#shared/unified-diff.ts';
import { unknownOutcomeText } from '../updates-view-core.ts';
import { summarizeFiles } from './diff-core.ts';
import { parkedStatusText, reviewHeadline } from './review-copy-core.ts';
import type { SessionDiffPayload } from './review-copy-core.ts';

type ReaderFileStatus = 'A' | 'M' | 'D' | 'R';

export type ReaderFile = Pick<DiffFile, 'path' | 'oldPath' | 'added' | 'removed' | 'binary' | 'oldBlobId' | 'patch'> & {
  status: ReaderFileStatus;
  contentHash: string | null;
  isGenerated: boolean;
  isTooLarge: boolean;
};

const STATUS_LETTER_BY_DIFF_STATUS: Record<string, ReaderFileStatus> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };

interface ReviewInput {
  status: string;
  reason: string | null;
  isFetched: boolean;
  hasCommits: boolean;
  hasDiffError: boolean;
  isWorkspace: boolean;
  state: string;
  files: readonly ReaderFile[];
}

export type DiffLayout = 'unified' | 'split';

const SPLIT_MIN_WIDTH_PX = 600;

export function effectiveDiffLayout(chosenLayout: DiffLayout, diffWidthPx: number): DiffLayout {
  return diffWidthPx < SPLIT_MIN_WIDTH_PX ? 'unified' : chosenLayout;
}

export interface ReviewView {
  sentence: string;
  statusLine: string | null;
  isEmpty: boolean;
  totals: { files: number; added: number; removed: number };
}

export function readerFilesOf(payload: SessionDiffPayload | null | undefined): ReaderFile[] {
  if (!payload) return [];
  const generatedPaths = new Set(payload.generatedPaths);
  const shownFiles = parseUnifiedDiff(payload.patch);
  const omittedFiles = (payload.omittedPaths ?? []).map((path): DiffFile => ({ path, oldPath: null, status: 'modified', added: 0, removed: 0, binary: false, oldBlobId: null, patch: '' }));
  const omittedPaths = new Set(payload.omittedPaths ?? []);
  const files = [...shownFiles, ...omittedFiles].map((file): ReaderFile => ({
    path: file.path,
    oldPath: file.oldPath,
    status: STATUS_LETTER_BY_DIFF_STATUS[file.status] ?? 'M',
    added: file.added,
    removed: file.removed,
    binary: file.binary,
    oldBlobId: file.oldBlobId,
    patch: file.patch,
    contentHash: payload.contentHashByPath[file.path] ?? null,
    isGenerated: generatedPaths.has(file.path),
    isTooLarge: omittedPaths.has(file.path),
  }));
  return [...files.filter((file) => !file.isGenerated), ...files.filter((file) => file.isGenerated)];
}

export function findReaderFile(files: readonly ReaderFile[], path: string | null): ReaderFile | null {
  if (path === null) return null;
  return files.find((file) => file.path === path) ?? files.find((file) => file.oldPath === path) ?? null;
}

export function stepReaderFile(files: readonly ReaderFile[], selectedPath: string | null, step: 1 | -1): string | null {
  const selectedIndex = files.findIndex((file) => file.path === selectedPath);
  const fallbackIndex = step === 1 ? 0 : files.length - 1;
  const nextIndex = selectedIndex === -1 ? fallbackIndex : Math.min(files.length - 1, Math.max(0, selectedIndex + step));
  return files[nextIndex]?.path ?? null;
}

function isLiveState(state: string) {
  return state !== STATES.DORMANT && state !== STATES.DONE && state !== STATES.FAILED;
}

const LANDING_STATUSES = new Set(['parked', 'merging', 'merged']);

export function reviewViewOf(input: ReviewInput): ReviewView {
  const { status, reason, isFetched, hasCommits, isWorkspace, state } = input;
  const totals = summarizeFiles(input.files);
  const headline = reviewHeadline({
    status, mergeReason: reason, fetched: isFetched, hasDiffError: input.hasDiffError, hasChanges: totals.files > 0 || hasCommits, hasCommits,
    isWorkspace, live: isLiveState(state), changedFileCount: totals.files,
  });
  const sentence = status === 'parked' ? `${headline.text}. ${parkedStatusText(reason)}` : headline.text;
  return {
    sentence,
    statusLine: LANDING_STATUSES.has(status) ? sentence : null,
    isEmpty: headline.isEmpty === true,
    totals,
  };
}

export type ReviewScope = 'all' | 'since-last-review';
type FileReadState = 'new' | 'changed-again' | 'viewed';
type ViewedHashByPath = ReviewState['viewedHashByPath'];

export function fileReadStateOf(file: ReaderFile, viewedHashByPath: ViewedHashByPath): FileReadState {
  if (!Object.hasOwn(viewedHashByPath, file.path)) return 'new';
  return viewedHashByPath[file.path] === file.contentHash ? 'viewed' : 'changed-again';
}

export function groupReaderFiles(files: readonly ReaderFile[], viewedHashByPath: ViewedHashByPath, scope: ReviewScope) {
  const unviewedFiles = files.filter((file) => fileReadStateOf(file, viewedHashByPath) !== 'viewed');
  return {
    newFiles: unviewedFiles.filter((file) => !file.isGenerated),
    viewedFiles: scope === 'all' ? files.filter((file) => fileReadStateOf(file, viewedHashByPath) === 'viewed') : [],
    generatedFiles: unviewedFiles.filter((file) => file.isGenerated),
  };
}

export function readerStateOf(input: { hasDiffError: boolean; isEmpty: boolean; fileCount: number; unviewedCount: number }): 'reviewing' | 'caught-up' | 'no-changes' | 'error' {
  if (input.hasDiffError) return 'error';
  if (input.isEmpty || input.fileCount === 0) return 'no-changes';
  return input.unviewedCount === 0 ? 'caught-up' : 'reviewing';
}

function shouldHoldUpdate(displayedPatch: string | null, latestPatch: string | null): boolean {
  return displayedPatch !== null && latestPatch !== null && displayedPatch !== latestPatch;
}

export function lineTextAt(patch: string, side: ReviewComment['side'], line: number): string | null {
  let oldLine = 0;
  let newLine = 0;
  let isInHunk = false;
  for (const patchLine of patch.split('\n')) {
    const hunkStart = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(patchLine);
    if (hunkStart) {
      oldLine = Number(hunkStart[1]);
      newLine = Number(hunkStart[2]);
      isInHunk = true;
      continue;
    }
    if (!isInHunk || patchLine === '' || patchLine.startsWith('\\')) continue;
    const marker = patchLine.charAt(0);
    const text = patchLine.slice(1);
    if (marker !== '+' && side === 'old' && oldLine === line) return text;
    if (marker !== '-' && side === 'new' && newLine === line) return text;
    if (marker !== '+') oldLine++;
    if (marker !== '-') newLine++;
  }
  return null;
}

function isCommentOutdated(comment: ReviewComment, file: ReaderFile | null): boolean {
  if (!file) return true;
  const currentText = lineTextAt(file.patch, comment.side, comment.line);
  return currentText !== comment.lineText;
}

export const STATUS_NAME_BY_LETTER: Readonly<Record<ReaderFile['status'], string>> = Object.freeze({
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
});

export const TOO_LARGE_FILE_TEXT = 'Too large to show here: this change set is too big to send whole, so later files come without their lines.';

export const DIFF_LAYOUTS: readonly { value: DiffLayout; label: string }[] = [
  { value: 'unified', label: 'Unified' },
  { value: 'split', label: 'Split' },
];

export const REVIEW_SCOPES: readonly { value: ReviewScope; label: string }[] = [
  { value: 'all', label: 'All changes' },
  { value: 'since-last-review', label: 'Changes since your last review' },
];

const REVIEWER_AGENT_NAMES: Readonly<Record<SessionReviewResult['reviewer']['agent'], string>> = Object.freeze({
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
});

export function reviewerStatusText(reviewResult: SessionReviewResult | null): string {
  if (!reviewResult) return 'A read-only reviewer on another agent or model reads this diff and reports what it finds.';
  const reviewerName = reviewResult.reviewer.model
    ? `${REVIEWER_AGENT_NAMES[reviewResult.reviewer.agent]} (${reviewResult.reviewer.model})`
    : REVIEWER_AGENT_NAMES[reviewResult.reviewer.agent];
  if (reviewResult.status === 'running') return `${reviewerName} is reviewing this diff.`;
  if (reviewResult.status === 'failed') return reviewResult.error ?? 'The review did not finish.';
  const findingCount = reviewResult.findings.length;
  return `${reviewerName}: ${reviewResult.verdict ?? 'no verdict'}, ${findingCount} finding${findingCount === 1 ? '' : 's'}.`;
}

const HANDBACK_TEXT: Readonly<Record<ReviewHandback['status'], string>> = Object.freeze({
  queued: 'Queued for the agent.',
  sent: 'Sent to the agent.',
  unsent: "Pasted into the agent's input but not submitted.",
  dropped: 'Not delivered: the agent never took it.',
});

export function reviewHandbackText(handback: ReviewHandback | null): string | null {
  return handback ? HANDBACK_TEXT[handback.status] : null;
}

export function reviewerFindingLabel(finding: SessionReviewResult['findings'][number]): string {
  return `${finding.severity} ${finding.line === null ? finding.path : `${finding.path}:${finding.line}`}`;
}

export function listedReaderFilesOf(files: readonly ReaderFile[], viewedHashByPath: ViewedHashByPath, scope: ReviewScope): ReaderFile[] {
  const { newFiles, viewedFiles, generatedFiles } = groupReaderFiles(files, viewedHashByPath, scope);
  return [...newFiles, ...viewedFiles, ...generatedFiles];
}

export function settledReaderPathOf(
  files: readonly ReaderFile[],
  requestedPath: string | null,
  selectedPath: string | null,
  placement: 'overlay' | 'screen',
): { selectedPath: string | null; consumedRequestedPath: boolean } {
  const requestedFile = findReaderFile(files, requestedPath);
  if (requestedFile) return { selectedPath: requestedFile.path, consumedRequestedPath: true };
  if (findReaderFile(files, selectedPath)) return { selectedPath, consumedRequestedPath: false };
  return { selectedPath: placement === 'overlay' ? files[0]?.path ?? null : null, consumedRequestedPath: false };
}

export function navigationStepForKey(key: string): 1 | -1 | 0 {
  if (key === 'j') return 1;
  if (key === 'k') return -1;
  return 0;
}

export function reviewErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function describeDocOpenFailure(
  filePath: string,
  failure: { isTimedOut: boolean; cause: string; refusedReply: { type: string; error?: string | null } | null },
): string {
  const reply = failure.refusedReply;
  if (reply === null) return unknownOutcomeText(failure) ?? `Could not open ${filePath}: ${failure.cause}`;
  return `Could not open ${filePath}: ${reply.type === 'session-doc-open-result' ? reply.error ?? 'unknown error' : 'unexpected reply'}`;
}

function commentAnnotationKeyOf(comment: ReviewComment, isOutdated: boolean): string {
  return [comment.id, comment.status, comment.replies.length, isOutdated].join(':');
}

export function diffMountKeyOf(
  sessionId: string,
  file: ReaderFile,
  chosenLayout: DiffLayout,
  isWideEnoughForSplit: boolean,
): string {
  return [sessionId, file.path, file.patch, file.contentHash, chosenLayout, isWideEnoughForSplit].join(String.fromCharCode(0));
}

export interface ReviewDraftAnchor {
  path: string;
  side: ReviewComment['side'];
  line: number;
  lineText: string;
}

interface ReviewAnnotationEntry {
  key: string;
  sessionId: string;
  comment: ReviewComment;
  isOutdated: boolean;
}

interface ReviewAnnotationPlan {
  annotations: { side: ReviewComment['side']; line: number; key: string }[];
  comments: ReviewAnnotationEntry[];
  liveKeySet: Set<string>;
}

export const DRAFT_ANNOTATION_KEY = 'draft';

export function buildReviewAnnotationPlan(
  sessionId: string | null,
  files: readonly ReaderFile[],
  reviewComments: readonly ReviewComment[],
  activeFile: ReaderFile | null,
  draftAnchor: ReviewDraftAnchor | null,
): ReviewAnnotationPlan {
  if (!sessionId || !activeFile) return { annotations: [], comments: [], liveKeySet: new Set() };
  const latestFile = findReaderFile(files, activeFile.path);
  const comments = reviewComments
    .filter((comment) => comment.path === activeFile.path)
    .map((comment): ReviewAnnotationEntry => {
      const isOutdated = isCommentOutdated(comment, latestFile);
      return { key: commentAnnotationKeyOf(comment, isOutdated), sessionId, comment, isOutdated };
    });
  const annotations = comments.map(({ key, comment, isOutdated }) => ({
    side: comment.side,
    line: isOutdated ? 0 : comment.line,
    key,
  }));
  if (draftAnchor?.path === activeFile.path) {
    annotations.push({ side: draftAnchor.side, line: draftAnchor.line, key: DRAFT_ANNOTATION_KEY });
  }
  return { annotations, comments, liveKeySet: new Set(comments.map((entry) => entry.key)) };
}

export function composerKeyActionOf(key: string, hasModifier: boolean): 'cancel' | 'send' | null {
  if (key === 'Escape') return 'cancel';
  if (key === 'Enter' && hasModifier) return 'send';
  return null;
}

export function isSameDraftAnchor(left: ReviewDraftAnchor | null, right: Pick<ReviewDraftAnchor, 'path' | 'side' | 'line'>): boolean {
  return left?.path === right.path && left.side === right.side && left.line === right.line;
}

export interface HeldReviewFile {
  sessionId: string;
  file: ReaderFile;
}

export function isHoldingReviewFile(held: HeldReviewFile | null, sessionId: string | null, latest: ReaderFile | null): boolean {
  return (
    held !== null &&
    latest !== null &&
    held.sessionId === sessionId &&
    held.file.path === latest.path &&
    shouldHoldUpdate(held.file.patch, latest.patch)
  );
}

export function isSameReviewTarget(
  currentSessionId: string | null,
  currentPath: string | null | undefined,
  targetSessionId: string,
  targetPath: string,
): boolean {
  return currentSessionId === targetSessionId && currentPath === targetPath;
}

export function createAnnotationRegistry<T extends { dispose: () => void }>() {
  const commentByKey = new Map<string, ReviewAnnotationEntry>();
  const mountedByKey = new Map<string, T>();
  let latestAnnotations: ReviewAnnotationPlan['annotations'] = [];

  return {
    sync(plan: ReviewAnnotationPlan): ReviewAnnotationPlan['annotations'] {
      commentByKey.clear();
      for (const entry of plan.comments) commentByKey.set(entry.key, entry);
      for (const [key, mounted] of [...mountedByKey.entries()]) {
        if (plan.liveKeySet.has(key)) continue;
        mounted.dispose();
        mountedByKey.delete(key);
      }
      latestAnnotations = plan.annotations;
      return latestAnnotations;
    },
    currentAnnotations(): ReviewAnnotationPlan['annotations'] {
      return latestAnnotations;
    },
    resolve(key: string, mount: (entry: ReviewAnnotationEntry) => T): T | null {
      const existing = mountedByKey.get(key);
      if (existing) return existing;
      const entry = commentByKey.get(key);
      if (!entry) return null;
      const created = mount(entry);
      mountedByKey.set(key, created);
      return created;
    },
    disposeAll(): void {
      for (const mounted of mountedByKey.values()) mounted.dispose();
      mountedByKey.clear();
      commentByKey.clear();
      latestAnnotations = [];
    },
  };
}
