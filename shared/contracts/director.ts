import { z } from 'zod';
import {
  DIRECTOR_COOLDOWN_SECONDS_RANGE,
  DIRECTOR_LEARNING_GOAL_RANGE,
  DIRECTOR_MAX_NUDGES_RANGE,
  DIRECTOR_MODES,
  DIRECTOR_SCOPES,
  DIRECTOR_USAGE_THRESHOLD_RANGE,
} from '../settings-ranges.ts';

export const DIRECTOR_LESSON_MAX_CHARS = 400;
export const DIRECTOR_PROMPT_MAX_CHARS = 2000;
export const DIRECTOR_REASON_MAX_CHARS = 400;
export const DIRECTOR_MAX_LESSONS = 100;
export const DIRECTOR_MAX_PROPOSALS = 30;

export const DIRECTOR_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'learning' as const,
  scope: 'all' as const,
  pinnedSessionIds: [] as readonly string[],
  selectedProjects: [] as readonly string[],
  learningGoal: 5,
  usageThresholdPercent: 85,
  maxNudgesPerSession: 3,
  cooldownSeconds: 120,
});

export const DirectorMode = z.enum(DIRECTOR_MODES, {
  error: 'director.mode must be learning or autonomous',
});
export type DirectorMode = z.infer<typeof DirectorMode>;

export const DirectorScope = z.enum(DIRECTOR_SCOPES, {
  error: 'director.scope must be all, pinned, or selected',
});
export type DirectorScope = z.infer<typeof DirectorScope>;

export const DirectorLessonScope = z.enum(['general', 'project']);
export type DirectorLessonScope = z.infer<typeof DirectorLessonScope>;

export const DirectorLessonSource = z.enum(['scan', 'approval', 'rejection', 'manual']);
export type DirectorLessonSource = z.infer<typeof DirectorLessonSource>;

export const DirectorConfidence = z.enum(['high', 'medium']);
export type DirectorConfidence = z.infer<typeof DirectorConfidence>;

export const DirectorProposalStatus = z.enum(['pending', 'approved', 'skipped', 'rejected', 'sent']);
export type DirectorProposalStatus = z.infer<typeof DirectorProposalStatus>;

export const DirectorProposalDecision = z.enum(['approve', 'skip', 'reject']);
export type DirectorProposalDecision = z.infer<typeof DirectorProposalDecision>;

export const DirectorSettings = z.object({
  enabled: z.boolean({ error: 'director.enabled must be a boolean' }).optional(),
  mode: DirectorMode.optional(),
  scope: DirectorScope.optional(),
  pinnedSessionIds: z.array(
    z.string({ error: 'director.pinnedSessionIds must be an array of session ids' }).min(1, { error: 'director.pinnedSessionIds entries must not be empty' }),
    { error: 'director.pinnedSessionIds must be an array of session ids' },
  ).optional(),
  selectedProjects: z.array(
    z.string({ error: 'director.selectedProjects must be an array of strings' }).min(1, { error: 'director.selectedProjects entries must not be empty' }),
    { error: 'director.selectedProjects must be an array of strings' },
  ).optional(),
  learningGoal: z.number({ error: 'director.learningGoal must be a whole number' })
    .int({ error: 'director.learningGoal must be a whole number' })
    .min(DIRECTOR_LEARNING_GOAL_RANGE.min, { error: `director.learningGoal must be between ${DIRECTOR_LEARNING_GOAL_RANGE.min} and ${DIRECTOR_LEARNING_GOAL_RANGE.max}` })
    .max(DIRECTOR_LEARNING_GOAL_RANGE.max, { error: `director.learningGoal must be between ${DIRECTOR_LEARNING_GOAL_RANGE.min} and ${DIRECTOR_LEARNING_GOAL_RANGE.max}` })
    .optional(),
  usageThresholdPercent: z.number({ error: 'director.usageThresholdPercent must be a whole number' })
    .int({ error: 'director.usageThresholdPercent must be a whole number' })
    .min(DIRECTOR_USAGE_THRESHOLD_RANGE.min, { error: `director.usageThresholdPercent must be between ${DIRECTOR_USAGE_THRESHOLD_RANGE.min} and ${DIRECTOR_USAGE_THRESHOLD_RANGE.max}` })
    .max(DIRECTOR_USAGE_THRESHOLD_RANGE.max, { error: `director.usageThresholdPercent must be between ${DIRECTOR_USAGE_THRESHOLD_RANGE.min} and ${DIRECTOR_USAGE_THRESHOLD_RANGE.max}` })
    .optional(),
  maxNudgesPerSession: z.number({ error: 'director.maxNudgesPerSession must be a whole number' })
    .int({ error: 'director.maxNudgesPerSession must be a whole number' })
    .min(DIRECTOR_MAX_NUDGES_RANGE.min, { error: `director.maxNudgesPerSession must be between ${DIRECTOR_MAX_NUDGES_RANGE.min} and ${DIRECTOR_MAX_NUDGES_RANGE.max}` })
    .max(DIRECTOR_MAX_NUDGES_RANGE.max, { error: `director.maxNudgesPerSession must be between ${DIRECTOR_MAX_NUDGES_RANGE.min} and ${DIRECTOR_MAX_NUDGES_RANGE.max}` })
    .optional(),
  cooldownSeconds: z.number({ error: 'director.cooldownSeconds must be a whole number' })
    .int({ error: 'director.cooldownSeconds must be a whole number' })
    .min(DIRECTOR_COOLDOWN_SECONDS_RANGE.min, { error: `director.cooldownSeconds must be between ${DIRECTOR_COOLDOWN_SECONDS_RANGE.min} and ${DIRECTOR_COOLDOWN_SECONDS_RANGE.max}` })
    .max(DIRECTOR_COOLDOWN_SECONDS_RANGE.max, { error: `director.cooldownSeconds must be between ${DIRECTOR_COOLDOWN_SECONDS_RANGE.min} and ${DIRECTOR_COOLDOWN_SECONDS_RANGE.max}` })
    .optional(),
}, { error: 'director must be an object' }).strict().optional();
export type DirectorSettings = z.infer<typeof DirectorSettings>;

export const DirectorLesson = z.object({
  id: z.string().min(1),
  scope: DirectorLessonScope,
  projectPath: z.string().nullable(),
  text: z.string().trim().min(1).max(DIRECTOR_LESSON_MAX_CHARS),
  enabled: z.boolean(),
  source: DirectorLessonSource,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict();
export type DirectorLesson = z.infer<typeof DirectorLesson>;

export const DirectorProposal = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  sessionName: z.string().min(1),
  projectPath: z.string(),
  proposedPrompt: z.string().trim().min(1).max(DIRECTOR_PROMPT_MAX_CHARS),
  reason: z.string().trim().min(1).max(DIRECTOR_REASON_MAX_CHARS),
  confidence: DirectorConfidence,
  status: DirectorProposalStatus,
  createdAt: z.number().int().nonnegative(),
  decidedAt: z.number().int().nonnegative().nullable(),
}).strict();
export type DirectorProposal = z.infer<typeof DirectorProposal>;

export const SessionLessonMemory = z.object({
  hash: z.string().min(1),
  lessonsById: z.record(z.string(), z.string()),
}).strict();
export type SessionLessonMemory = z.infer<typeof SessionLessonMemory>;

export const DirectorPersistedState = z.object({
  version: z.literal(1),
  approvalsCount: z.number().int().nonnegative(),
  lastScanAt: z.number().int().nonnegative().nullable(),
  lessons: z.array(DirectorLesson).max(DIRECTOR_MAX_LESSONS),
  proposals: z.array(DirectorProposal).max(DIRECTOR_MAX_PROPOSALS),
  sessionLessonMemory: z.record(z.string(), SessionLessonMemory),
}).strict();
export type DirectorPersistedState = z.infer<typeof DirectorPersistedState>;

export const DirectorStateSnapshot = z.object({
  enabled: z.boolean(),
  mode: DirectorMode,
  scope: DirectorScope,
  approvalsCount: z.number().int().nonnegative(),
  learningGoal: z.number().int().positive(),
  usageThresholdPercent: z.number().int().min(10).max(100),
  usageGuardPaused: z.boolean(),
  usageGuardReason: z.string().nullable(),
  scanning: z.boolean(),
  lastScanAt: z.number().int().nonnegative().nullable(),
  lessons: z.array(DirectorLesson),
  proposals: z.array(DirectorProposal),
  sessionNudgeCounts: z.record(z.string(), z.number().int().nonnegative()),
}).strict();
export type DirectorStateSnapshot = z.infer<typeof DirectorStateSnapshot>;

export const DirectorEvalResult = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('defer'),
    reason: z.string().trim().min(1).max(DIRECTOR_REASON_MAX_CHARS),
  }).strict(),
  z.object({
    action: z.literal('nudge'),
    prompt: z.string().trim().min(1).max(DIRECTOR_PROMPT_MAX_CHARS),
    reason: z.string().trim().min(1).max(DIRECTOR_REASON_MAX_CHARS),
    confidence: DirectorConfidence,
  }).strict(),
]);
export type DirectorEvalResult = z.infer<typeof DirectorEvalResult>;

export const DirectorScanResult = z.object({
  lessons: z.array(z.object({
    scope: DirectorLessonScope,
    projectPath: z.string().nullable().optional(),
    text: z.string().trim().min(1).max(DIRECTOR_LESSON_MAX_CHARS),
  }).strict()).max(20),
}).strict();
export type DirectorScanResult = z.infer<typeof DirectorScanResult>;
