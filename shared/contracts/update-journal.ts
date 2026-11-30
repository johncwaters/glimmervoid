import { z } from 'zod';

const UPDATE_CHANNELS = Object.freeze(['release'] as const);
export const UpdateChannel = z.enum(UPDATE_CHANNELS, { error: `updateChannel must be one of ${UPDATE_CHANNELS.join(', ')}` });
export const UpdateRunState = z.enum(['idle', 'running', 'staged', 'succeeded', 'failed', 'discarded', 'interrupted']);
export const UpdateStepId = z.enum(['fetch', 'stage', 'install', 'link-deps', 'build']);
export const UpdateStepStatus = z.enum(['pending', 'running', 'succeeded', 'failed']);

export const UpdateJournalStep = z.object({
  id: UpdateStepId,
  status: UpdateStepStatus,
  startedAt: z.number().finite().nullable(),
  finishedAt: z.number().finite().nullable(),
  outputTail: z.array(z.string()),
}).strict();

const UpdateJournalWaiting = z.object({
  fromSha: z.string().nullable(),
  toSha: z.string().nullable(),
  toVersion: z.string().nullable(),
  steps: z.array(UpdateJournalStep),
  startedAt: z.number().finite().nullable(),
  finishedAt: z.number().finite().nullable(),
}).strict();

export const UpdateJournal = z.object({
  state: UpdateRunState,
  fromSha: z.string().nullable(),
  toSha: z.string().nullable(),
  toVersion: z.string().nullable(),
  channel: UpdateChannel,
  steps: z.array(UpdateJournalStep),
  activeStep: UpdateStepId.nullable(),
  reason: z.string().nullable(),
  startedAt: z.number().finite().nullable(),
  finishedAt: z.number().finite().nullable(),
  failedAtHandOff: z.boolean().optional(),
  waiting: UpdateJournalWaiting.optional(),
}).strict();

export const UpdateJournalSummary = UpdateJournal.pick({
  state: true,
  activeStep: true,
  reason: true,
  startedAt: true,
  finishedAt: true,
}).extend({ readyVersion: z.string().nullable().optional() });

export type UpdateChannel = z.infer<typeof UpdateChannel>;
export type UpdateJournal = z.infer<typeof UpdateJournal>;
export type UpdateJournalStep = z.infer<typeof UpdateJournalStep>;
export type UpdateJournalSummary = z.infer<typeof UpdateJournalSummary>;
export type UpdateRunState = z.infer<typeof UpdateRunState>;
export type UpdateStepId = z.infer<typeof UpdateStepId>;
export type UpdateStepStatus = z.infer<typeof UpdateStepStatus>;
