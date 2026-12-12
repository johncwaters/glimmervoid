import { z } from 'zod';
import { PlanGate } from './plan-gate.ts';

import { STATES } from '../states.ts';
import { ModelSelection, SAFE_LAUNCH_ARGUMENT_PATTERN } from './agent-models.ts';
import { LinkedPr, MyPr } from './my-prs.ts';
import { STUDIO_REPO_NAME_MAX } from './studio-repos.ts';
import { AgentAccountId } from './agent-accounts.ts';
import { AgentNeedReply, AgentSecretsEnvReply } from './secrets.ts';
import { AgentArenaReply } from './race.ts';
import { AgentWargamesReply } from './wargames.ts';
import { AgentWakeReply } from './wakes.ts';
import { AgentMemoryReply } from './memory.ts';
import { AgentClaimReply } from './file-claims.ts';
import { AgentDisplayReply } from './session-displays.ts';
import { AgentPreviewReply } from './session-previews.ts';
import { AgentCodemapReply } from './codemap.ts';
import { InFlightReview, QueuedReview, ReviewDraft } from './team-review.ts';
import { REVIEW_TEXT_MAX_CHARS, ReviewCommentId } from './review-state.ts';
import { WhiteboardAgentReply } from './whiteboard.ts';

export const SessionDriverKind = z.enum(['pty', 'acp']);

export const ParentLink = z.object({
  sessionId: z.string().min(1),
  box: z.object({ id: z.string().min(1).max(40), title: z.string().max(80), repoName: z.string().max(STUDIO_REPO_NAME_MAX).default(''), stepId: z.string().min(1).max(40).nullable().default(null) }).nullable().default(null),
});
export type ParentLink = z.infer<typeof ParentLink>;

export const MergeStatus = z.enum(['none', 'pending-review', 'merging', 'parked', 'merged']);
export type MergeStatus = z.infer<typeof MergeStatus>;

export const TASK_TITLE_MAX_LENGTH = 120;
export const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_\-. ()]{1,64}$/;
export const SESSION_NAME_RULE_TEXT = 'Session name may only contain letters, numbers, spaces, dashes, dots, underscores, and parentheses (max 64 chars)';
export const TASK_TITLE_CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/;
export const TaskTitle = z.string().refine((title) => !TASK_TITLE_CONTROL_CHARACTERS.test(title)).trim().max(TASK_TITLE_MAX_LENGTH);
export const RefinedTaskTitle = z.object({ title: z.string().nullable(), name: z.string().nullable().optional() }).strict();
export const SessionState = z.enum(STATES);
export const UnseenOutcome = z.enum(['finished', 'failed']);
export const SnoozeCause = z.enum(['memory', 'budget', 'operator']);

export const ASK_USER_QUESTION_TOOL_NAME = 'AskUserQuestion';
export const REQUEST_USER_INPUT_TOOL_NAME = 'request_user_input';

export const CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS = 4000;
export { CONVERSATION_PERMISSION_HOOK_EVENT } from '../question-tool-hold.ts';
export const CONVERSATION_TOOL_RESULT_HOOK_EVENT = 'posttooluse-conversation';
const CONVERSATION_QUESTION_MAX_CHARS = 1000;
export const CONVERSATION_ANSWER_MAX_CHARS = 2000;
const CONVERSATION_OPTION_PREVIEW_MAX_CHARS = 4000;

export const ConversationQuestion = z.object({
  question: z.string().min(1).max(CONVERSATION_QUESTION_MAX_CHARS),
  header: z.string().max(100).default(''),
  options: z.array(z.object({
    label: z.string().min(1).max(200),
    description: z.string().max(CONVERSATION_QUESTION_MAX_CHARS).default(''),
    preview: z.string().default('').transform((preview) => preview.slice(0, CONVERSATION_OPTION_PREVIEW_MAX_CHARS)),
  })).max(8).default([]),
  multiSelect: z.boolean().default(false),
});

const ELICITATION_MAX_FIELDS = 12;

export const ElicitationField = z.strictObject({
  name: z.string().min(1).max(100),
  title: z.string().max(200),
  description: z.string().max(CONVERSATION_QUESTION_MAX_CHARS),
  type: z.enum(['string', 'number', 'integer', 'boolean', 'enum']),
  options: z.array(z.string().min(1).max(200)).max(50),
  isRequired: z.boolean(),
});

export const ElicitationRequest = z.strictObject({
  serverName: z.string().min(1).max(200),
  message: z.string().max(CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS),
  mode: z.enum(['form', 'url']),
  url: z.string().url().max(2000).nullable(),
  fields: z.array(ElicitationField).max(ELICITATION_MAX_FIELDS),
});

export const ConversationApproval = z.object({
  requestId: z.string().min(1).max(128),
  kind: z.enum(['question', 'permission', 'elicitation']),
  toolName: z.string().min(1).max(200).optional(),
  summary: z.string().max(CONVERSATION_APPROVAL_SUMMARY_MAX_CHARS),
  isSummaryTruncated: z.boolean(),
  questions: z.array(ConversationQuestion).min(1).max(4).optional(),
  elicitation: ElicitationRequest.optional(),
});

export const PermissionDecision = z.enum(['allow', 'deny']);

export const CHAT_OUTBOX_TEXT_MAX_CHARS = 4000;
export const CHAT_OUTBOX_FAILURE_MAX_CHARS = 500;
export const CHAT_OUTBOX_MAX_ENTRIES = 20;
export const CHAT_SEND_MAX_ATTACHMENTS = 8;
export const UPLOAD_FILENAME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}(-chat)?(\.[a-z0-9]{1,16})?$/;
export const UploadFileName = z.string().regex(UPLOAD_FILENAME_PATTERN);
export const ChatOutboxOrigin = z.enum(['operator', 'board-answer', 'stop-background']);

export const ChatOutboxEntry = z.object({
  entryId: z.string().min(1).max(64),
  text: z.string().max(CHAT_OUTBOX_TEXT_MAX_CHARS),
  attachments: z.array(UploadFileName).max(CHAT_SEND_MAX_ATTACHMENTS).default([]),
  state: z.enum(['held', 'next', 'sending', 'submitted', 'failed']),
  failure: z.string().max(CHAT_OUTBOX_FAILURE_MAX_CHARS).nullable(),
  shouldOpenTerminal: z.boolean().default(false),
  origin: ChatOutboxOrigin.default('operator'),
}).strict();

export const ConversationAnswers = z.record(z.string().max(CONVERSATION_QUESTION_MAX_CHARS), z.string().max(CONVERSATION_ANSWER_MAX_CHARS));


export const ATTENTION_NOTE_MAX_CHARS = 500;
const ATTENTION_QUESTION_ORIGINS = ['agent', 'secret'] as const;
const ATTENTION_NOTE_ORIGINS = ['wake-failed', 'child-kept', 'loop-guard', 'reaction', 'question-posted'] as const;
export const AttentionOrigin = z.enum([...ATTENTION_QUESTION_ORIGINS, ...ATTENTION_NOTE_ORIGINS]);
export const AttentionNoteOrigin = z.enum(ATTENTION_NOTE_ORIGINS);
export const AttentionNote = z.object({ origin: AttentionNoteOrigin, note: z.string().max(ATTENTION_NOTE_MAX_CHARS), at: z.number() }).strict();
export const ATTENTION_NOTE_NOTIFY_CATEGORY = 'note';
export const QUIET_NOTIFY_CATEGORIES: ReadonlySet<string> = new Set([ATTENTION_NOTE_NOTIFY_CATEGORY]);
export type AttentionOrigin = z.infer<typeof AttentionOrigin>;
export type AttentionNoteOrigin = z.infer<typeof AttentionNoteOrigin>;
export type AttentionNote = z.infer<typeof AttentionNote>;

export const AttentionOwner = z.enum(['operator', 'parent', 'race', 'wargames']);
export type AttentionOwner = z.infer<typeof AttentionOwner>;

export const DONE_MEANS_MAX_LINES = 12;

const DoneMeansLine = z.string({ error: 'each done line must be a string' })
  .trim()
  .min(1, { error: 'a done line must not be empty' })
  .max(200, { error: 'a done line must be at most 200 characters' })
  .regex(/^[^\r\n]*$/, { error: 'a done line must be one line' });

const DoneMeansLines = z.array(DoneMeansLine, { error: 'done must be a list of lines' }).min(1, { error: 'done needs at least one line' }).max(DONE_MEANS_MAX_LINES, { error: `done takes at most ${DONE_MEANS_MAX_LINES} lines` });

const DONE_LINE_COMMAND_MISSING = 'each done line needs a command: a plain program and arguments that exits 0 when the line holds';

export const AgentDoneLine = z.object({
  text: DoneMeansLine,
  command: z.string({ error: (issue) => (issue.input === undefined ? DONE_LINE_COMMAND_MISSING : 'command must be a string') })
    .trim()
    .min(1, { error: 'command must not be empty' })
    .max(400, { error: 'command must be at most 400 characters' })
    .regex(/^[^\r\n]*$/, { error: 'command must be one line' }),
}).strict();

export const AgentDoneRequest = z.object({
  lines: z.array(AgentDoneLine, { error: 'lines must be a list' })
    .min(1, { error: 'done needs at least one line' })
    .max(DONE_MEANS_MAX_LINES, { error: `done takes at most ${DONE_MEANS_MAX_LINES} lines` }),
}).strict();

const MAX_DATE_MS = 8.64e15;

export const UsageLimit = z.object({
  resetsAtMs: z.number().min(0).max(MAX_DATE_MS),
  window: z.string().min(1).max(40),
});
export type UsageLimit = z.infer<typeof UsageLimit>;

export const SessionSnapshot = z.object({
  id: z.string(),
  name: z.string(),
  taskTitle: TaskTitle.nullable().default(null),
  taskTitleIsCustom: z.boolean().default(false),
  path: z.string(),
  workingDirectory: z.string().nullable().default(null),
  agent: z.string(),
  agentDrawsAlternateScreen: z.boolean().default(false),
  hasTerminal: z.boolean().default(true),
  state: SessionState,
  stateSince: z.number(),
  workElapsedMs: z.number().nonnegative().default(0),
  workSince: z.number().nullable().default(null),
  dangerouslySkipPermissions: z.boolean(),
  saneYolo: z.boolean().default(false),
  ephemeral: z.boolean(),
  attentionOwner: AttentionOwner.default('operator'),
  isWorktree: z.boolean(),
  isWorkspace: z.boolean().default(false),
  resumeSessionId: z.string().nullable(),
  activeAgents: z.number().int().nonnegative(),
  awaitingBackgroundTasks: z.boolean(),
  isStopping: z.boolean().default(false),
  pendingPromptKind: z.string().nullable(),
  usageLimit: UsageLimit.nullable().default(null),
  mergeStatus: MergeStatus.nullable(),
  mergeReason: z.string().nullable(),
  worktreeNotice: z.string().nullable(),
  failureReason: z.string().nullable().optional(),
  snoozeCause: SnoozeCause.nullable().default(null),
  unseenOutcome: UnseenOutcome.nullable().default(null),
  accountId: AgentAccountId.nullable().default(null),
  parent: ParentLink.nullable().default(null),
  isStudioMain: z.boolean().default(false),
  modelSelection: ModelSelection.nullable().default(null),
  effectiveBase: z.string().nullable(),
  linkedPrs: z.array(LinkedPr).default([]),
  attentionNotes: z.array(AttentionNote).default([]),
  planGate: PlanGate.nullable().default(null),
  conversationApproval: ConversationApproval.nullable().default(null),
  chatOutbox: z.array(ChatOutboxEntry).max(CHAT_OUTBOX_MAX_ENTRIES).default([]),
  doneMeans: z.array(z.string()).default([]),
  agentDoneLines: z.array(AgentDoneLine).default([]),
  auditLog: z.array(z.unknown()),
}).passthrough();

export type RefinedTaskTitle = z.infer<typeof RefinedTaskTitle>;
export type SessionState = z.infer<typeof SessionState>;
export type UnseenOutcome = z.infer<typeof UnseenOutcome>;
export type SnoozeCause = z.infer<typeof SnoozeCause>;
export type SessionSnapshot = z.infer<typeof SessionSnapshot>;
export type ConversationApproval = z.infer<typeof ConversationApproval>;
export type ElicitationField = z.infer<typeof ElicitationField>;
export type ElicitationRequest = z.infer<typeof ElicitationRequest>;
export type ChatOutboxEntry = z.infer<typeof ChatOutboxEntry>;
export type ChatOutboxOrigin = z.infer<typeof ChatOutboxOrigin>;
export type ConversationQuestion = z.infer<typeof ConversationQuestion>;
export type ConversationAnswers = z.infer<typeof ConversationAnswers>;
export type PermissionDecision = z.infer<typeof PermissionDecision>;

export const AGENT_URL_ENV = 'GLIMMERVOID_AGENT_URL';
export const SIGN_URL_ENV = 'GLIMMERVOID_SIGN_URL';
export const SSH_SIGN_BODY_CAP_BYTES = 1024 * 1024;

export const SshSignRequest = z.object({
  namespace: z.literal('git', { error: 'namespace must be git' }),
  publicKey: z.string({ error: 'publicKey must be a string' }).min(1, { error: 'publicKey must not be empty' }).max(16384, { error: 'publicKey must be at most 16384 characters' }),
  payload: z.base64({ error: 'payload must be base64' }),
}).strict();

export const SshSignReply = z.union([
  z.object({ ok: z.literal(true), signature: z.string() }).strict(),
  z.object({ ok: z.literal(false), error: z.string() }).strict(),
]);

export type SshSignRequest = z.infer<typeof SshSignRequest>;
export type SshSignReply = z.infer<typeof SshSignReply>;

export const GIT_CREDENTIAL_URL_ENV = 'GLIMMERVOID_GIT_CREDENTIAL_URL';
export const GIT_CREDENTIAL_PATH_PREFIX = '/git-credential/';
export const GIT_CREDENTIAL_BODY_CAP_BYTES = 16 * 1024;

export const GitCredentialRequest = z.strictObject({
  protocol: z.string().max(40),
  host: z.string().max(255),
});

export const GitCredentialReply = z.union([
  z.strictObject({ found: z.literal(true), username: z.string().min(1), password: z.string().min(1), passwordExpiryUtc: z.number().int().positive() }),
  z.strictObject({ found: z.literal(false) }),
]);

export type GitCredentialRequest = z.infer<typeof GitCredentialRequest>;
export type GitCredentialReply = z.infer<typeof GitCredentialReply>;
const CLI_SESSION_COMMANDS = ['push', 'spawn', 'send', 'read', 'close', 'attention', 'sessions', 'edit', 'review', 'reviews', 'prs', 'link-pr', 'settings', 'why', 'whiteboard', 'checkout', 'packs', 'need', 'secrets', 'arena', 'wargames', 'comments', 'wake', 'memory', 'claim', 'preview', 'display', 'done', 'check', 'codemap'] as const;
export const SESSION_COMMANDS = [...CLI_SESSION_COMMANDS, 'show'] as const;
export const AGENT_API_VERBS = [...CLI_SESSION_COMMANDS, 'limits', 'answer'] as const;
export const AGENT_COMMANDS = [...AGENT_API_VERBS, 'show'] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];
export type AgentApiVerb = (typeof AGENT_API_VERBS)[number];

export const STILL_RUNNING_VERBS: readonly AgentApiVerb[] = ['push', 'checkout', 'packs'];


export const AgentSpawnRequest = z.object({
  prompt: z.string({ error: 'prompt must be a string' })
    .min(1, { error: 'prompt must not be empty' })
    .max(20000, { error: 'prompt must be at most 20000 characters' })
    .refine((prompt) => !prompt.trimStart().startsWith('-'), { message: 'prompt must not start with a dash, which the agent CLI would read as an option' }),
  name: z.string({ error: 'name must be a string' }).min(1, { error: 'name must not be empty' }).max(200, { error: 'name must be at most 200 characters' }).optional(),
  agent: z.string({ error: 'agent must be a string' }).min(1, { error: 'agent must not be empty' }).max(40, { error: 'agent must be at most 40 characters' }).optional(),
  model: z.string({ error: 'model must be a string' }).max(200, { error: 'model must be at most 200 characters' }).regex(SAFE_LAUNCH_ARGUMENT_PATTERN, { error: 'model uses only letters, digits and . _ : / [ ] -, because it reaches the agent command line' }).optional(),
  effort: z.string({ error: 'effort must be a string' }).max(40, { error: 'effort must be at most 40 characters' }).regex(SAFE_LAUNCH_ARGUMENT_PATTERN, { error: 'effort uses only letters, digits and . _ : / [ ] -, because it reaches the agent command line' }).optional(),
  done: DoneMeansLines.optional(),
  account: z.string({ error: 'account must be a string' }).trim().min(1, { error: 'account must not be empty' }).max(60, { error: 'account must be at most 60 characters' }).optional(),
  repo: z.string({ error: 'repo must be a string' }).min(1, { error: 'repo must not be empty' }).max(4096, { error: 'repo must be at most 4096 characters' }).optional(),
  about: z.string({ error: 'about must be a string' }).min(1, { error: 'about must not be empty' }).max(4096, { error: 'about must be at most 4096 characters' }).optional(),
  step: z.string({ error: 'step must be a string' }).min(1, { error: 'step must not be empty' }).max(40, { error: 'step must be at most 40 characters' }).optional(),
}).strict();

const SessionTarget = z.string({ error: 'the session must be a string' }).min(1, { error: 'the session must not be empty' }).max(300, { error: 'the session must be at most 300 characters' });

export const AgentSendRequest = z.object({
  words: z.array(z.string({ error: 'each word must be a string' }).max(20000, { error: 'each word must be at most 20000 characters' }), { error: 'words must be a list' })
    .min(1, { error: 'send needs text' })
    .max(5000, { error: 'send takes at most 5000 words' }),
  to: SessionTarget.optional(),
}).strict();

const ChannelReadCursor = z.string({ error: 'cursor must be a string' })
  .max(120, { error: 'cursor must be at most 120 characters' })
  .regex(/^[pc]\.[a-zA-Z0-9_-]+\.\d+\.\d+$/, { error: 'cursor must be the nextCursor a previous read returned' });

export const AgentReadRequest = z.object({
  child: SessionTarget.optional(),
  cursor: ChannelReadCursor.optional(),
}).strict();

export const AgentCloseRequest = z.object({
  child: SessionTarget,
  discard: z.boolean().optional(),
}).strict();

export const HeldAskId = z.string().min(1).max(128);

export const AgentAnswerRequest = z.union([
  z.object({ child: SessionTarget, ask: HeldAskId, answers: z.record(z.string(), z.string().min(1)) }).strict(),
  z.object({ child: SessionTarget, ask: HeldAskId, toOperator: z.literal(true) }).strict(),
]);

const AgentChannelEntry = z.object({
  from: z.enum(['parent', 'child', 'sibling', 'glimmervoid']),
  at: z.number().finite(),
  text: z.string(),
  truncated: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  totalChars: z.number().int().positive().optional(),
  remainingChars: z.number().int().nonnegative().optional(),
}).strict();

export const AgentReadReply = z.object({
  ok: z.literal(true),
  channels: z.array(z.object({
    sessionId: z.string(),
    name: z.string(),
    entries: z.array(AgentChannelEntry),
    dropped: z.number().int().nonnegative(),
    nextCursor: z.string().nullable(),
  }).strict()),
}).strict();

export const AGENT_ATTENTION_NOTE_SEPARATOR = ' | ';

export const AgentAttentionRequest = z.object({
  note: z.string({ error: 'note must be a string' }).min(1, { error: 'note must not be empty' }).max(ATTENTION_NOTE_MAX_CHARS, { error: `note must be at most ${ATTENTION_NOTE_MAX_CHARS} characters` }),
}).strict();

export const AgentAttentionReply = z.union([
  z.object({ ok: z.literal(true), pending: z.boolean() }).strict(),
  z.object({ ok: z.literal(false), error: z.string() }).strict(),
]);

export const AgentBoardRow = z.object({
  id: SessionSnapshot.shape.id,
  name: SessionSnapshot.shape.name,
  agent: SessionSnapshot.shape.agent,
  state: SessionSnapshot.shape.state,
  ephemeral: SessionSnapshot.shape.ephemeral,
}).strict();

export const AgentPullRequestRequest = z.object({
  pr: z.string({ error: 'pr must be a string' }).min(1, { error: 'pr must not be empty' }).max(300, { error: 'pr must be at most 300 characters' }),
}).strict();

export const AgentReviewsRequest = z.object({
  pr: AgentPullRequestRequest.shape.pr.optional(),
}).strict();

const AGENT_SETTINGS_COMMANDS = ['list', 'get'] as const;

export const AgentSettingsRequest = z.object({
  command: z.enum(AGENT_SETTINGS_COMMANDS, { error: 'command must be list or get' }),
  path: z.string({ error: 'path must be a string' }).min(1, { error: 'path must not be empty' }).max(200, { error: 'path must be at most 200 characters' }).optional(),
}).strict();

const AGENT_PACKS_COMMANDS = ['guide', 'check', 'list', 'install', 'preview', 'status', 'request-approval', 'remove', 'add', 'update'] as const;
const PACK_FOLDER_COMMANDS: readonly string[] = ['check', 'install', 'preview'];
const PACK_NAME_COMMANDS: readonly string[] = ['status', 'request-approval', 'remove'];

const StillRunningTicket = z.uuid({ error: 'ticket must be the ticket a still-running reply gave' });

export const AgentPacksRequest = z.object({
  command: z.enum(AGENT_PACKS_COMMANDS, { error: `command must be one of ${AGENT_PACKS_COMMANDS.join(', ')}` }),
  path: z.string({ error: 'path must be a string' }).min(1, { error: 'path must not be empty' }).max(4096, { error: 'path must be at most 4096 characters' }).optional(),
  name: z.string({ error: 'name must be a string' }).min(1, { error: 'name must not be empty' }).max(40, { error: 'a pack name is at most 40 characters' }).optional(),
  url: z.string({ error: 'url must be a string' }).min(1, { error: 'url must not be empty' }).max(500, { error: 'url must be at most 500 characters' }).optional(),
  ticket: StillRunningTicket.optional(),
}).strict()
  .refine((request) => !PACK_FOLDER_COMMANDS.includes(request.command) || request.path !== undefined, { error: 'check, install and preview need the path of a pack folder' })
  .refine((request) => !PACK_NAME_COMMANDS.includes(request.command) || request.name !== undefined, { error: 'status, request-approval and remove need the name of a pack' })
  .refine((request) => request.command !== 'add' || request.url !== undefined, { error: 'add needs the https URL of a git repository' });

const AGENT_COMMENTS_COMMANDS = ['list', 'reply', 'resolve'] as const;

export const AgentCommentsRequest = z.object({
  command: z.enum(AGENT_COMMENTS_COMMANDS, { error: 'command must be list, reply or resolve' }),
  commentId: ReviewCommentId.optional(),
  text: z.string({ error: 'text must be a string' }).trim().min(1, { error: 'text must not be empty' }).max(REVIEW_TEXT_MAX_CHARS, { error: `text must be at most ${REVIEW_TEXT_MAX_CHARS} characters` }).optional(),
}).strict()
  .refine((request) => request.command === 'list' || request.commentId !== undefined, { error: 'reply and resolve need the comment id, for example c-0123abcd' })
  .refine((request) => request.command !== 'reply' || request.text !== undefined, { error: 'reply needs the text of the answer' });

const AgentReviewCommentRow = z.object({ id: z.string(), path: z.string(), line: z.number(), side: z.enum(['old', 'new']), text: z.string() }).strict();

export const AgentWhyRequest = z.object({
  target: z.string({ error: 'target must be a string' }).min(1, { error: 'target must not be empty' }).max(4200, { error: 'target must be at most 4200 characters' }),
}).strict();

export const AgentPushRequest = z.object({ ticket: StillRunningTicket.optional() }).strict();

export const AgentCheckoutRequest = z.object({
  repo: z.string({ error: 'repo must be a string' }).min(1, { error: 'repo must not be empty' }).max(4096, { error: 'repo must be at most 4096 characters' }),
  ticket: StillRunningTicket.optional(),
}).strict();

export const AgentSettingsReply = z.union([
  z.object({ ok: z.literal(true), text: z.string(), readout: z.unknown() }).strict(),
  z.object({ ok: z.literal(false), error: z.string() }).strict(),
]);

const PullRequestIdentity = QueuedReview.pick({ key: true, title: true, url: true, author: true });

export const AgentReviewsReply = z.object({
  ok: z.literal(true),
  configured: z.boolean(),
  reason: z.string().nullable(),
  reviewing: z.array(PullRequestIdentity.extend({ phase: InFlightReview.shape.phase })),
  queued: z.array(PullRequestIdentity),
  drafts: z.array(PullRequestIdentity.extend({
    status: ReviewDraft.shape.status,
    verdict: z.string(),
    summary: ReviewDraft.shape.summary,
    comments: z.number().int().nonnegative(),
    isOutOfDate: z.boolean(),
  })),
}).strict();

export const AgentReviewDetailReply = z.object({
  ok: z.literal(true),
  key: z.string(),
  state: z.enum(['drafted', 'reviewing', 'queued']),
  phase: InFlightReview.shape.phase.nullable(),
  note: z.string().nullable(),
  draft: ReviewDraft.nullable(),
}).strict();

export const AgentPrsReply = z.object({
  ok: z.literal(true),
  configured: z.boolean(),
  prs: z.array(z.object({
    key: MyPr.shape.key, title: MyPr.shape.title, url: MyPr.shape.url, state: MyPr.shape.state, isDraft: MyPr.shape.isDraft,
    stage: MyPr.shape.stage, reviewDecision: MyPr.shape.reviewDecision, approvals: MyPr.shape.approvals,
    unresolvedThreads: MyPr.shape.unresolvedThreads, behindBy: MyPr.shape.behindBy, mergeable: MyPr.shape.mergeable,
    isInMergeQueue: MyPr.shape.isInMergeQueue, checks: MyPr.shape.checks.pick({ state: true, failing: true }),
  }).strict()),
}).strict();

export const SESSION_DOC_BODY_CAP_BYTES = 256 * 1024;
export const SESSION_DOC_PATH_MAX_CHARS = 4096;
export const SESSION_DOCS_MAX = 20;

export const AgentEditRequest = z.object({
  path: z.string({ error: 'path must be a string' })
    .min(1, { error: 'path must not be empty' })
    .max(SESSION_DOC_PATH_MAX_CHARS, { error: `path must be at most ${SESSION_DOC_PATH_MAX_CHARS} characters` }),
}).strict();

export const SHOWN_FILE_CAP_BYTES = 200 * 1024 * 1024;
export const SessionDoc = z.object({
  path: z.string(),
  name: z.string(),
  surfacedAt: z.number().finite(),
}).strict();

export type AgentEditRequest = z.infer<typeof AgentEditRequest>;
export type AgentDoneRequest = z.infer<typeof AgentDoneRequest>;
export type AgentDoneLine = z.infer<typeof AgentDoneLine>;
export type SessionDoc = z.infer<typeof SessionDoc>;

export const SessionLimits = z.object({
  commands: z.array(z.object({
    name: z.enum(SESSION_COMMANDS),
    answers: z.boolean(),
    reason: z.string().optional(),
  }).strict()),
}).strict();

export const AgentLimitsReply = SessionLimits.extend({ ok: z.literal(true) }).strict();

export const AgentRefusal = z.object({ ok: z.literal(false), error: z.string(), reason: z.string().optional() }).strict();

const AgentOkReply = z.object({ ok: z.literal(true) }).strict();

export const AgentStillRunningReply = z.object({ ok: z.literal(true), finished: z.literal(false), ticket: z.uuid(), note: z.string() }).strict();

const AgentCheckReply = z.object({
  ok: z.literal(true),
  finished: z.boolean(),
  passed: z.boolean(),
  note: z.string().optional(),
  lines: z.array(z.object({ line: z.string(), command: z.string(), status: z.enum(['pass', 'fail', 'timeout', 'skipped']), output: z.string() }).strict()),
}).strict();

export const AGENT_REPLY_SCHEMAS = Object.freeze({
  push: z.union([z.object({ ok: z.literal(true), landedOn: z.string().nullable(), pushed: z.boolean(), note: z.string().optional() }).strict(), AgentStillRunningReply, AgentRefusal]),
  spawn: z.union([z.object({ ok: z.literal(true), sessionId: z.string(), name: z.string(), note: z.string(), advice: z.string().optional() }).strict(), AgentRefusal]),
  send: z.union([AgentOkReply, AgentRefusal]),
  read: z.union([AgentReadReply, AgentRefusal]),
  close: z.union([z.object({ ok: z.literal(true), closed: z.string() }).strict(), AgentRefusal]),
  attention: z.union([AgentAttentionReply, AgentRefusal]),
  sessions: z.union([z.object({ ok: z.literal(true), sessions: z.array(AgentBoardRow) }).strict(), AgentRefusal]),
  edit: z.union([z.object({ ok: z.literal(true), path: z.string(), name: z.string() }).strict(), AgentRefusal]),
  done: z.union([z.object({ ok: z.literal(true), note: z.string() }).strict(), AgentRefusal]),
  check: z.union([AgentCheckReply, AgentRefusal]),
  review: z.union([z.object({ ok: z.literal(true), key: z.string(), status: z.enum(['queued', 'running']), note: z.string() }).strict(), AgentRefusal]),
  reviews: z.union([AgentReviewsReply, AgentReviewDetailReply, AgentRefusal]),
  prs: z.union([AgentPrsReply, AgentRefusal]),
  'link-pr': z.union([z.object({ ok: z.literal(true), key: z.string(), url: z.string() }).strict(), AgentRefusal]),
  settings: z.union([AgentSettingsReply, AgentRefusal]),
  why: z.union([z.object({ ok: z.literal(true), text: z.string() }).strict(), AgentRefusal]),
  whiteboard: z.union([WhiteboardAgentReply, AgentRefusal]),
  checkout: z.union([z.object({ ok: z.literal(true), path: z.string(), branch: z.string() }).strict(), AgentStillRunningReply, AgentRefusal]),
  packs: z.union([z.object({ ok: z.literal(true), text: z.string(), hasProblem: z.boolean() }).strict(), AgentStillRunningReply, AgentRefusal]),
  need: z.union([AgentNeedReply, AgentRefusal]),
  secrets: z.union([AgentSecretsEnvReply, AgentRefusal]),
  limits: z.union([AgentLimitsReply, AgentRefusal]),
  answer: z.union([AgentOkReply, AgentRefusal]),
  arena: z.union([AgentArenaReply, AgentRefusal]),
  wargames: z.union([AgentWargamesReply, AgentRefusal]),
  comments: z.union([z.object({ ok: z.literal(true), comments: z.array(AgentReviewCommentRow) }).strict(), AgentOkReply, AgentRefusal]),
  wake: z.union([AgentWakeReply, AgentRefusal]),
  memory: z.union([AgentMemoryReply, AgentRefusal]),
  claim: z.union([AgentClaimReply, AgentRefusal]),
  preview: z.union([AgentPreviewReply, AgentRefusal]),
  display: z.union([AgentDisplayReply, AgentRefusal]),
  codemap: z.union([AgentCodemapReply, AgentRefusal]),
}) satisfies { readonly [V in AgentApiVerb]: z.ZodType };

export type AgentRefusal = z.infer<typeof AgentRefusal>;
export type AgentReplyBodyOf<V extends AgentApiVerb> = z.infer<(typeof AGENT_REPLY_SCHEMAS)[V]>;

export type AgentSpawnRequest = z.infer<typeof AgentSpawnRequest>;
export type AgentSendRequest = z.infer<typeof AgentSendRequest>;
export type AgentReadRequest = z.infer<typeof AgentReadRequest>;
export type AgentCloseRequest = z.infer<typeof AgentCloseRequest>;
export type AgentAnswerRequest = z.infer<typeof AgentAnswerRequest>;
export type AgentReadReply = z.infer<typeof AgentReadReply>;
export type SessionCommand = (typeof SESSION_COMMANDS)[number];
export type SessionLimits = z.infer<typeof SessionLimits>;
export type AgentLimitsReply = z.infer<typeof AgentLimitsReply>;
export type AgentAttentionRequest = z.infer<typeof AgentAttentionRequest>;
export type AgentAttentionReply = z.infer<typeof AgentAttentionReply>;
export type AgentBoardRow = z.infer<typeof AgentBoardRow>;
export type AgentPullRequestRequest = z.infer<typeof AgentPullRequestRequest>;
export type AgentSettingsRequest = z.infer<typeof AgentSettingsRequest>;
export type AgentPacksRequest = z.infer<typeof AgentPacksRequest>;
export type AgentWhyRequest = z.infer<typeof AgentWhyRequest>;
export type AgentCommentsRequest = z.infer<typeof AgentCommentsRequest>;
export type AgentCheckoutRequest = z.infer<typeof AgentCheckoutRequest>;
export type AgentPushRequest = z.infer<typeof AgentPushRequest>;
export type AgentSettingsReply = z.infer<typeof AgentSettingsReply>;
export type AgentReviewsRequest = z.infer<typeof AgentReviewsRequest>;
export type AgentReviewsReply = z.infer<typeof AgentReviewsReply>;
export type AgentReviewDetailReply = z.infer<typeof AgentReviewDetailReply>;
export type AgentPrsReply = z.infer<typeof AgentPrsReply>;
