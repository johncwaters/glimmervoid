import { z } from 'zod';
import { DONE_MEANS_MAX_LINES } from './session.ts';

const VERIFICATION_CHECK_LIMIT = 12;
export const VERIFICATION_OUTPUT_TAIL_BYTES = 4000;

export const AGENT_DONE_CHECK_ID_PREFIX = 'agent-done-';
export const PANEL_MIN_CHANGED_LINES = 20;

export function agentDoneCheckIdOf(lineIndex: number): string {
  return `${AGENT_DONE_CHECK_ID_PREFIX}${lineIndex + 1}`;
}
export const BOARD_LAYOUT_CHECK_ID = 'board-layout';
const BUILT_IN_CHECK_IDS: readonly string[] = [BOARD_LAYOUT_CHECK_ID];
const VERIFICATION_RUN_CHECK_LIMIT = VERIFICATION_CHECK_LIMIT + DONE_MEANS_MAX_LINES + BUILT_IN_CHECK_IDS.length + 1;

const checkId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

const configCheckId = checkId
  .refine((id) => !id.startsWith(AGENT_DONE_CHECK_ID_PREFIX), { error: `check ids starting ${AGENT_DONE_CHECK_ID_PREFIX} are kept for the agent's Done means commands` })
  .refine((id) => !BUILT_IN_CHECK_IDS.includes(id), { error: `check ids ${BUILT_IN_CHECK_IDS.join(', ')} are kept for Glimmervoid's built-in checks` });

const VerificationCheckSpec = z.strictObject({
  id: configCheckId,
  command: z.string().min(1).max(400),
});

export const VerificationSettings = z.strictObject({
  checks: z.array(VerificationCheckSpec).max(VERIFICATION_CHECK_LIMIT).default([]),
  timeoutSeconds: z.number().int().min(5).max(1800).default(300),
  gate: z.strictObject({
    enabled: z.boolean().default(false),
    required: z.array(configCheckId).max(VERIFICATION_CHECK_LIMIT).optional(),
  }).default({ enabled: false }),
});

const CHECK_STATUSES = ['pass', 'fail', 'timeout', 'skipped'] as const;

export const CheckOutcome = z.strictObject({
  id: checkId,
  command: z.string(),
  status: z.enum(CHECK_STATUSES),
  exitCode: z.number().int().nullable(),
  outputTail: z.string().max(VERIFICATION_OUTPUT_TAIL_BYTES * 2),
  doneLineText: z.string().min(1).optional(),
});

const VERIFICATION_STATUSES = ['running', 'passed', 'failed'] as const;

export const VerificationRun = z.strictObject({
  sessionId: z.string().min(1),
  sig: z.string(),
  status: z.enum(VERIFICATION_STATUSES),
  checks: z.array(CheckOutcome).max(VERIFICATION_RUN_CHECK_LIMIT),
  finishedAt: z.number().int().nullable(),
});

const StoredCheckOutcome = z.object({
  id: z.string(),
  command: z.string(),
  status: z.enum(['pass', 'fail', 'timeout', 'skipped']),
  exitCode: z.number().nullable(),
  outputTail: z.string(),
  doneLineText: z.string().optional(),
});

const StoredShownRun = z.object({
  sessionId: z.string(),
  sig: z.string(),
  status: z.enum(['passed', 'failed']),
  checks: z.array(StoredCheckOutcome),
  finishedAt: z.number().nullable(),
});

export const ShownRunsFile = z.strictObject({ version: z.literal(1), runs: z.array(StoredShownRun) });

export type VerificationSettings = z.infer<typeof VerificationSettings>;
export type CheckOutcome = z.infer<typeof CheckOutcome>;
export type VerificationRun = z.infer<typeof VerificationRun>;
export type FinishedVerificationRun = VerificationRun & { status: 'passed' | 'failed' };
export type ShownRunsFile = z.infer<typeof ShownRunsFile>;

export const CHECK_STATUS_WORDS: Record<CheckOutcome['status'], string> = {
  pass: 'Passed',
  fail: 'Failed',
  timeout: 'Timed out',
  skipped: 'Skipped',
};
