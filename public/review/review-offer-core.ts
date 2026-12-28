import type { SessionReviewAgent, SessionReviewResult } from '#shared/contracts/session-review.ts';
import { isPlanLimitsExhausted } from '#shared/plan-limits-core.ts';
import type { PlanLimitReadingLike } from '#shared/plan-limits-core.ts';
import type { SessionState } from '#shared/states.ts';
import { STATES } from '#shared/states.ts';

const REVIEW_OFFER_MIN_CODE_LINES = 30;
const REVIEW_OFFER_MIN_ACTIVE_WORK_MS = 60_000;
const REVIEW_OFFER_FALLBACK_CODE_LINES = 60;
export const REVIEW_OFFER_DISMISS_COOLDOWN_MS = 30 * 60 * 1000;
export const REVIEW_OFFER_AGENTS: readonly SessionReviewAgent[] = Object.freeze(['codex', 'claude-code', 'antigravity']);

const REVIEW_OFFER_AGENT_LABELS: Readonly<Record<SessionReviewAgent, string>> = Object.freeze({
  'claude-code': 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
});

const LOCKFILE_BASENAMES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'gemfile.lock',
  'poetry.lock',
  'composer.lock',
  'go.sum',
  'flake.lock',
  'uv.lock',
  'podfile.lock',
  'pubspec.lock',
  'mix.lock',
  'pipfile.lock',
]);

const NON_CODE_EXTENSIONS: readonly string[] = [
  '.md', '.mdx', '.txt', '.rst', '.adoc',
  '.json', '.jsonl', '.svg', '.csv', '.tsv', '.lock', '.log', '.snap',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf',
  '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.webm', '.mp3', '.wav',
];
const EXACT_DOC_BASENAMES: ReadonlySet<string> = new Set(['license', 'changelog', 'copying', 'notice', 'authors', 'readme']);
const SETTLED_STATES: ReadonlySet<SessionState> = new Set([STATES.COMPLETE, STATES.IDLE]);

interface ReviewOfferFile {
  path: string;
  added: number;
  removed: number;
  status?: string;
  contentHash?: string | null;
  binary?: boolean;
  isGenerated?: boolean;
}

export interface ReviewOfferCandidate {
  agent: SessionReviewAgent;
  installed: boolean;
  signedIn: boolean;
  limited: boolean;
  hasOpenQuota?: boolean;
}

interface ReviewOfferDismissal {
  dismissedUntilMs: number;
  fingerprint: string;
}

export type ReviewOfferDismissalMap = Record<string, ReviewOfferDismissal>;

interface ReviewOfferInput {
  sessionAgent: string;
  state: SessionState;
  isWorktree: boolean;
  activeWorkMs: number;
  files: readonly ReviewOfferFile[];
  reviewerResult: SessionReviewResult | null;
  currentDiffSig?: string | null;
  reviewedFingerprint?: string | null;
  candidates: readonly ReviewOfferCandidate[];
  preferredAgent?: SessionReviewAgent | null;
  dismissal: ReviewOfferDismissal | null;
  nowMs: number;
  minCodeLines?: number;
  minActiveWorkMs?: number;
  fallbackCodeLines?: number;
}

export interface ReviewOffer {
  agent: SessionReviewAgent;
  shortLabel: string;
  label: string;
  codeLines: number;
  fingerprint: string;
}

function isCodeFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim().toLowerCase();
  if (!normalized) return false;
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1] ?? '';
  if (!basename) return false;
  if (LOCKFILE_BASENAMES.has(basename) || EXACT_DOC_BASENAMES.has(basename)) return false;
  if (NON_CODE_EXTENSIONS.some((ext) => basename.endsWith(ext))) return false;
  return true;
}

function countCodeLines(files: readonly ReviewOfferFile[]): number {
  let total = 0;
  for (const file of files) {
    if (file.binary || file.isGenerated || !isCodeFilePath(file.path)) continue;
    total += Math.max(0, file.added) + Math.max(0, file.removed);
  }
  return total;
}

export function diffFingerprintOf(files: readonly ReviewOfferFile[]): string {
  const parts: string[] = [];
  for (const file of files) {
    if (file.binary || file.isGenerated || !isCodeFilePath(file.path)) continue;
    parts.push(`${file.path}:${file.status ?? 'M'}:${file.contentHash ?? ''}:${file.added}:${file.removed}`);
  }
  parts.sort();
  return parts.join('|');
}

export function isVendorPlanLimited(limits: PlanLimitReadingLike | null | undefined, nowMs: number): boolean {
  return isPlanLimitsExhausted(limits, nowMs);
}

function selectCrossLabReviewer(
  candidates: readonly ReviewOfferCandidate[],
  sessionAgent: string,
  preferredAgent: SessionReviewAgent | null = null,
): SessionReviewAgent | null {
  const eligible = candidates.filter((candidate) => (
    candidate.agent !== sessionAgent && candidate.installed && candidate.signedIn && !candidate.limited
  ));
  if (eligible.length === 0) return null;
  if (preferredAgent) {
    const preferred = eligible.find((candidate) => candidate.agent === preferredAgent);
    if (preferred) return preferred.agent;
  }
  const byOrder = [...eligible].sort((left, right) => {
    const quotaDiff = Number(Boolean(right.hasOpenQuota)) - Number(Boolean(left.hasOpenQuota));
    if (quotaDiff !== 0) return quotaDiff;
    return REVIEW_OFFER_AGENTS.indexOf(left.agent) - REVIEW_OFFER_AGENTS.indexOf(right.agent);
  });
  return byOrder[0]?.agent ?? null;
}

function isOfferSuppressedByReview(
  reviewerResult: SessionReviewResult | null,
  currentDiffSig: string | null | undefined,
  reviewedFingerprint: string | null | undefined,
  fingerprint: string,
): boolean {
  if (!reviewerResult) return false;
  if (reviewerResult.status === 'running') return true;
  if (reviewerResult.status !== 'done') return false;
  if (currentDiffSig !== undefined && currentDiffSig !== null) return reviewerResult.sig === currentDiffSig;
  if (reviewedFingerprint !== undefined) return reviewedFingerprint !== null && reviewedFingerprint === fingerprint;
  return true;
}

function isOfferSuppressedByDismissal(dismissal: ReviewOfferDismissal | null, fingerprint: string, nowMs: number): boolean {
  if (!dismissal) return false;
  return nowMs < dismissal.dismissedUntilMs || dismissal.fingerprint === fingerprint;
}

function meetsSubstantiveThreshold(input: ReviewOfferInput, codeLines: number): boolean {
  const minCodeLines = input.minCodeLines ?? REVIEW_OFFER_MIN_CODE_LINES;
  if (codeLines < minCodeLines) return false;
  const minActiveWorkMs = input.minActiveWorkMs ?? REVIEW_OFFER_MIN_ACTIVE_WORK_MS;
  const fallbackCodeLines = input.fallbackCodeLines ?? REVIEW_OFFER_FALLBACK_CODE_LINES;
  return input.activeWorkMs >= minActiveWorkMs || codeLines >= fallbackCodeLines;
}

export function computeReviewOffer(input: ReviewOfferInput): ReviewOffer | null {
  if (!input.isWorktree || !SETTLED_STATES.has(input.state)) return null;
  const codeLines = countCodeLines(input.files);
  if (!meetsSubstantiveThreshold(input, codeLines)) return null;
  const fingerprint = diffFingerprintOf(input.files);
  if (isOfferSuppressedByReview(input.reviewerResult, input.currentDiffSig, input.reviewedFingerprint, fingerprint)) return null;
  if (isOfferSuppressedByDismissal(input.dismissal, fingerprint, input.nowMs)) return null;
  const agent = selectCrossLabReviewer(input.candidates, input.sessionAgent, input.preferredAgent ?? null);
  if (!agent) return null;
  const shortLabel = REVIEW_OFFER_AGENT_LABELS[agent];
  return { agent, shortLabel, label: `Review with ${shortLabel}`, codeLines, fingerprint };
}

export function parseDismissalMap(raw: unknown): ReviewOfferDismissalMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const dismissalsBySession: ReviewOfferDismissalMap = {};
  for (const [sessionId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.dismissedUntilMs !== 'number' || !Number.isFinite(record.dismissedUntilMs)) continue;
    if (typeof record.fingerprint !== 'string') continue;
    dismissalsBySession[sessionId] = { dismissedUntilMs: record.dismissedUntilMs, fingerprint: record.fingerprint };
  }
  return dismissalsBySession;
}
