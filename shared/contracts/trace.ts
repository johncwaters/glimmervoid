import { z } from 'zod';
import { CHAT_SEND_MAX_ATTACHMENTS, UploadFileName, UsageLimit } from './session.ts';

export const MAX_RAW_LINE_CHARS = 4000;
export const MAX_TRACE_BODY_CHARS = 65_536;
export const MAX_RECORD_IMAGES = 8;

export const MAX_ANSWERED_QUESTIONS = 8;
export const MAX_ANSWERED_QUESTION_OPTIONS = 20;
export const ANSWERED_QUESTION_TEXT_MAX_CHARS = 1000;

export const AnsweredQuestion = z.strictObject({
  question: z.string().max(ANSWERED_QUESTION_TEXT_MAX_CHARS),
  options: z.array(z.string().max(ANSWERED_QUESTION_TEXT_MAX_CHARS)).max(MAX_ANSWERED_QUESTION_OPTIONS),
  chosen: z.array(z.string().max(ANSWERED_QUESTION_TEXT_MAX_CHARS)).max(MAX_ANSWERED_QUESTION_OPTIONS),
});
export type AnsweredQuestion = z.infer<typeof AnsweredQuestion>;

export const PermissionMode = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto', 'other']);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const TraceImage = z.strictObject({
  fileName: UploadFileName,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  byteSize: z.number().int().positive(),
});
export type TraceImage = z.infer<typeof TraceImage>;

const TraceRecordBase = z.object({
  ts: z.number().finite(),
  uuid: z.string().nullable(),
  parentUuid: z.string().nullable(),
  vendorSessionId: z.string().min(1),
  agentId: z.string().min(1).optional(),
  agentType: z.string().min(1).optional(),
  transcriptOffset: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  usage: z.strictObject({ messageId: z.string().min(1).max(200), outputTokens: z.number().int().nonnegative() }).optional(),
});

export const SUBAGENT_SIGNAL_EVENT = 'subagent-signal';
export const REBASELINE_EVENT = 'rebaseline';
export const RebaselineSignal = z.strictObject({ startsNewConversation: z.boolean() });
export type RebaselineSignal = z.infer<typeof RebaselineSignal>;

const SubagentSignalFields = {
  phase: z.enum(['start', 'stop']),
  subagentId: z.string().min(1),
  subagentType: z.string().min(1).nullable(),
  task: z.string().min(1).nullable(),
};

export const SubagentSignal = z.strictObject({ ...SubagentSignalFields, ts: z.number() });
export type SubagentSignal = z.infer<typeof SubagentSignal>;

export const BACKGROUND_TASK_SIGNAL_EVENT = 'background-task-signal';

const BackgroundTaskSignalFields = {
  phase: z.enum(['start', 'stop']),
  taskId: z.string().min(1),
  taskType: z.string().min(1).nullable(),
};

export const BackgroundTaskSignal = z.strictObject({ ...BackgroundTaskSignalFields, ts: z.number() });
export type BackgroundTaskSignal = z.infer<typeof BackgroundTaskSignal>;

export const AGENT_MESSAGE_SENT_EVENT = 'agent-message-sent';

const AgentMessageFields = {
  toSessionId: z.string().min(1).max(200),
  direction: z.enum(['toChild', 'toParent', 'toSibling']),
};

export const AgentMessageSignal = z.strictObject({ ...AgentMessageFields, ts: z.number() });
export type AgentMessageSignal = z.infer<typeof AgentMessageSignal>;

export const SYSTEM_DELIVERY_EVENT = 'system-delivery';

const SystemDeliveryFields = {
  textHash: z.string().regex(/^[0-9a-f]{64}$/),
};

export const SystemDeliverySignal = z.strictObject({ ...SystemDeliveryFields, ts: z.number() });
export type SystemDeliverySignal = z.infer<typeof SystemDeliverySignal>;

const MAX_LOCATIONS = 16;

const TraceToolKind = z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);

const TraceToolLocation = z.strictObject({
  path: z.string().min(1).max(MAX_RAW_LINE_CHARS),
  line: z.number().int().nonnegative().optional(),
});

const WireTraceRecordVariants = [
  TraceRecordBase.extend({
    kind: z.literal('prompt'),
    text: z.string(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('expansion'),
    text: z.string(),
    toolUseId: z.string().min(1).optional(),
    midTurn: z.literal(true).optional(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('thinking'),
    text: z.string(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('assistant'),
    text: z.string(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('tool_call'),
    toolUseId: z.string().min(1),
    name: z.string().min(1),
    input: z.unknown(),
    toolKind: TraceToolKind.optional(),
    locations: z.array(TraceToolLocation).min(1).max(MAX_LOCATIONS).optional(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('tool_result'),
    toolUseId: z.string().min(1),
    content: z.string(),
    isError: z.boolean(),
    truncated: z.boolean(),
    subagentId: z.string().min(1).optional(),
    backgroundTaskId: z.string().min(1).optional(),
    backgroundTaskName: z.string().min(1).optional(),
    backgroundTaskSummary: z.string().min(1).optional(),
    images: z.array(TraceImage).min(1).max(MAX_RECORD_IMAGES).optional(),
    answeredQuestions: z.array(AnsweredQuestion).min(1).max(MAX_ANSWERED_QUESTIONS).optional(),
  }),
  TraceRecordBase.extend({ kind: z.literal('subagent'), ...SubagentSignalFields }),
  TraceRecordBase.extend({ kind: z.literal('background-task'), ...BackgroundTaskSignalFields }),
  TraceRecordBase.extend({
    kind: z.literal('session'),
    vendor: z.string().min(1),
    transcriptPath: z.string().min(1),
    reason: z.string().min(1).optional(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('attachments'),
    files: z.array(UploadFileName).min(1).max(CHAT_SEND_MAX_ATTACHMENTS),
    pastedPrefix: z.string().max(MAX_RAW_LINE_CHARS),
    fromTranscript: z.literal(true).optional(),
  }),
  TraceRecordBase.extend({ kind: z.literal('board-answer') }),
  TraceRecordBase.extend({ kind: z.literal('agent-message'), ...AgentMessageFields }),
  TraceRecordBase.extend({
    kind: z.literal('usage_limit'),
    text: z.string().max(MAX_RAW_LINE_CHARS),
    ...UsageLimit.shape,
  }),
  TraceRecordBase.extend({
    kind: z.literal('notice'),
    text: z.string().max(MAX_RAW_LINE_CHARS),
  }),
  TraceRecordBase.extend({
    kind: z.literal('command-output'),
    text: z.string().max(MAX_RAW_LINE_CHARS),
    isError: z.boolean(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('compaction'),
    tokensBefore: z.number().int().nonnegative().nullable(),
    tokensAfter: z.number().int().nonnegative().nullable(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('agent-error'),
    text: z.string().max(MAX_RAW_LINE_CHARS),
    retryInMs: z.number().int().nonnegative().nullable(),
    attempt: z.number().int().positive().nullable(),
    maxAttempts: z.number().int().positive().nullable(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('hook-message'),
    hookEvent: z.string().min(1).max(200),
    toolName: z.string().min(1).max(200).nullable(),
    text: z.string().max(MAX_RAW_LINE_CHARS),
    isError: z.boolean(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('permission-mode'),
    mode: PermissionMode,
    modeName: z.string().min(1).max(64),
  }),
  TraceRecordBase.extend({
    kind: z.literal('model-change'),
    model: z.string().min(1).max(200),
  }),
  TraceRecordBase.extend({
    kind: z.literal('restart'),
    startsNewConversation: z.boolean(),
  }),
  TraceRecordBase.extend({
    kind: z.literal('raw'),
    line: z.string().max(MAX_RAW_LINE_CHARS),
  }),
] as const;

export const WireTraceRecord = z.discriminatedUnion('kind', WireTraceRecordVariants);

export const TraceRecord = z.discriminatedUnion('kind', [
  ...WireTraceRecordVariants,
  TraceRecordBase.extend({
    kind: z.literal('system_delivery'),
    ...SystemDeliveryFields,
  }),
]);

export type TraceRecord = z.infer<typeof TraceRecord>;

export const TraceCheckpoint = z.object({
  transcriptPath: z.string().min(1),
  vendorSessionId: z.string().min(1),
  offset: z.number().int().nonnegative(),
  ingestedSubagentPaths: z.array(z.string().min(1)),
  offsetByTranscriptPath: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  subagentOffsetByPath: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
});

export type TraceCheckpoint = z.infer<typeof TraceCheckpoint>;
