import { z } from 'zod';
import { VerificationRun } from '../verification.ts';
import { ReviewHandback, SessionReviewAgent, SessionReviewResult } from '../session-review.ts';
import { MergeStatus } from '../session.ts';
import { sessionId, requestId, loose, looseCollection, nullableString, DiffBase, SessionCommit, timestamp, optionalError, InstallFailureKind, InstallDetail, INSTALL_DETAIL_MAX_FOLDERS } from './control-fields.ts';

const diffFilePath = z.string().min(1).max(4096);
const blobId = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);

export const worktreeClientVariants = [
  loose('watch-session-changes', { id: sessionId.nullable() }),
  loose('request-diff-file', { id: sessionId, requestId, path: diffFilePath, oldBlobId: blobId.nullable(), newBlobId: blobId }),
  loose('run-session-review', { id: sessionId, agent: SessionReviewAgent.optional(), force: z.unknown().optional(), requestId }),
  loose('send-session-review', { id: sessionId, startedAt: z.number().int().nonnegative(), requestId }),
] as const;

export const worktreeServerVariants = [
  looseCollection('session-merge-status', {
    id: sessionId,
    mergeStatus: MergeStatus,
    reason: nullableString,
    parked: z.boolean(),
    timestamp,
  }),
  looseCollection('session-worktree-blocked', {
    id: sessionId,
    session: z.string(),
    branch: nullableString,
    notice: nullableString,
    timestamp,
  }),
  looseCollection('session-worktree-warning', {
    id: sessionId,
    session: z.string(),
    branch: nullableString,
    notice: nullableString,
    failureKind: InstallFailureKind.optional(),
    installDetails: z.array(InstallDetail).max(INSTALL_DETAIL_MAX_FOLDERS).optional(),
    timestamp,
  }),
  looseCollection('session-worktree-ready', {
    id: sessionId,
    session: z.string(),
    branch: nullableString,
    base: nullableString,
    timestamp,
  }),
  loose('session-diff', {
    commits: z.array(SessionCommit),
    id: sessionId,
    patch: z.string(),
    omittedPaths: z.array(z.string()).optional(),
    contentHashByPath: z.record(z.string(), z.string().nullable()),
    generatedPaths: z.array(z.string()),
    hasCommits: z.boolean(),
    bases: z.array(DiffBase),
  }),
  loose('session-diff-error', { id: sessionId, message: z.string() }),
  loose('diff-file', {
    requestId,
    id: sessionId,
    path: z.string(),
    ok: z.boolean(),
    oldContents: z.string().nullable(),
    newContents: z.string().nullable(),
    error: optionalError,
  }),
  looseCollection('verification-run', { id: sessionId, run: VerificationRun.nullable() }),
  looseCollection('session-review', { id: sessionId, result: SessionReviewResult.nullable() }),
  looseCollection('session-review-handback', { id: sessionId, handback: ReviewHandback.nullable() }),
  loose('session-changed', { id: sessionId }),
] as const;
