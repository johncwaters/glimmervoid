import { z } from 'zod';

const FINDING_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
export const FindingSeverity = z.enum(FINDING_SEVERITIES);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

export const ReviewVerdict = z.enum(['APPROVE', 'APPROVE WITH NITS', 'REQUEST CHANGES', 'BLOCKED']);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

export const ReviewFinding = z.object({
  path: z.string().min(1),
  line: z.number().int().positive().nullable(),
  side: z.enum(['RIGHT', 'LEFT']),
  severity: FindingSeverity,
  reviewer: z.string().min(1),
  disposition: z.enum(['ACTIONABLE', 'NIT', 'AMBIGUOUS']).nullable(),
  body: z.string().min(1),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const SESSION_REVIEW_AGENTS = ['claude-code', 'codex', 'antigravity'] as const;
export const SessionReviewAgent = z.enum(SESSION_REVIEW_AGENTS);
export type SessionReviewAgent = z.infer<typeof SessionReviewAgent>;

const REVIEW_HANDBACK_STATUSES = ['queued', 'sent', 'unsent', 'dropped'] as const;
export const ReviewHandback = z.strictObject({
  startedAt: z.number().int().nonnegative(),
  status: z.enum(REVIEW_HANDBACK_STATUSES),
  at: z.number().int().nonnegative(),
});
export type ReviewHandback = z.infer<typeof ReviewHandback>;

export const SessionReviewResult = z.strictObject({
  sessionId: z.string().min(1),
  sig: z.string(),
  reviewer: z.strictObject({ agent: SessionReviewAgent, model: z.string().min(1).nullable() }),
  status: z.enum(['running', 'done', 'failed']),
  verdict: ReviewVerdict.nullable(),
  summary: z.string(),
  findings: z.array(ReviewFinding),
  error: z.string().nullable(),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().nullable(),
});
export type SessionReviewResult = z.infer<typeof SessionReviewResult>;
