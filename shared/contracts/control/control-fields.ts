import { z } from 'zod';
import { PlanGate } from '../plan-gate.ts';
import { TerminalPrompt } from '../terminal-prompt.ts';
import { GH_SEGMENT } from '../github-ids.ts';
import { WHITEBOARD_LIMITS } from '../whiteboard.ts';
import { AgentDoneLine, AttentionNote, ParentLink, AttentionOwner, CHAT_OUTBOX_MAX_ENTRIES, ChatOutboxEntry, ConversationApproval, SESSION_DOC_PATH_MAX_CHARS, SessionState, SnoozeCause, TaskTitle, UnseenOutcome, UsageLimit } from '../session.ts';
import { UpdateChannel, UpdateJournalSummary } from '../update-journal.ts';
import { LinkedPr, SessionPrLinks } from '../my-prs.ts';
import { AgentAccountId } from '../agent-accounts.ts';
import { ModelSelection } from '../agent-models.ts';

export const CHANGES_POLL_INTERVAL_MS = 4_000;

export const requestId = z.string().nullable().optional();
export const seq = z.number().int().positive();
export const appliedSeq = z.number().int().nonnegative();
export const collectionFields = { seq };
const mutatingReplyFields = { appliedSeq };
export const ResentRequest = z.looseObject({ requestId: z.string(), resent: z.literal(true), madeAgoMs: z.number().nonnegative().optional().catch(undefined) });
export const FORGOTTEN_RESEND_SCOPE = 'forgotten-resend';
export const sessionId = z.string();
export const KeptWorkPath = z.object({ path: z.string(), reason: z.string() }).strict();
export type KeptWorkPath = z.infer<typeof KeptWorkPath>;
export const GithubTeam = z.object({ org: z.string().regex(GH_SEGMENT), slug: z.string().regex(GH_SEGMENT), name: z.string() });
export type GithubTeam = z.infer<typeof GithubTeam>;

export const PullRequestKey = SessionPrLinks.shape.unlinkedKeys.unwrap().element;

const GITHUB_PULL_REQUEST_URL_RE = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([0-9]+)(?:[/?#].*)?$/i;

export function pullRequestKeyFromReference(reference: string): string | null {
  const trimmedReference = reference.trim();
  const urlMatch = GITHUB_PULL_REQUEST_URL_RE.exec(trimmedReference);
  const candidateKey = urlMatch ? `${urlMatch[1]}#${urlMatch[2]}` : trimmedReference;
  const parsedKey = PullRequestKey.safeParse(candidateKey);
  return parsedKey.success ? parsedKey.data : null;
}
export function loose<const Type extends string>(type: Type): z.ZodObject<{ type: z.ZodLiteral<Type> }, z.core.$loose>;
export function loose<const Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape): z.ZodObject<{ type: z.ZodLiteral<Type> } & Shape, z.core.$loose>;
export function loose(type: string, shape?: z.ZodRawShape) {
  return z.looseObject({ type: z.literal(type), ...shape });
}

export function looseCollection<const Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape): z.ZodObject<{ type: z.ZodLiteral<Type>; seq: typeof seq } & Shape, z.core.$loose> {
  return loose(type, { ...collectionFields, ...shape });
}

export function looseMutatingReply<const Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape): z.ZodObject<{ type: z.ZodLiteral<Type>; appliedSeq: typeof appliedSeq } & Shape, z.core.$loose> {
  return loose(type, { ...mutatingReplyFields, ...shape });
}

export function openObject(): z.ZodObject<Record<never, never>, z.core.$loose>;
export function openObject<Shape extends z.ZodRawShape>(shape: Shape): z.ZodObject<Shape, z.core.$loose>;
export function openObject(shape: z.ZodRawShape = {}) {
  return z.looseObject(shape);
}
export const nullableString = z.string().nullable();
export const DiffBase = z.object({ member: nullableString, ref: nullableString, sha: z.string(), verified: z.boolean() });
export const SessionCommit = z.object({ member: nullableString, sha: z.string().regex(/^[0-9a-f]{40,64}$/), subject: z.string(), isSigned: z.boolean() });
export const timestamp = z.number().finite();
export const optionalTimestamp = timestamp.optional();
export const optionalError = nullableString.optional();
export const opaqueObject = openObject();
export const sessionDocPath = z.string().min(1).max(SESSION_DOC_PATH_MAX_CHARS);
export const trailSteps = z.array(z.union([
  openObject({ at: timestamp, tool: z.string(), detail: z.string() }),
  openObject({ at: timestamp, note: z.string() }),
]));
export const CustomAgentSummaryRow = z.object({
  id: z.string(),
  label: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  resolvable: z.boolean().nullable(),
  isShadowedByBuiltIn: z.boolean(),
}).strict();
export type CustomAgentSummaryRow = z.infer<typeof CustomAgentSummaryRow>;

export const PlanLimitsVendor = z.enum(['claude', 'codex', 'kimi', 'antigravity']);
export type PlanLimitsVendor = z.infer<typeof PlanLimitsVendor>;
export const ConnectableAgent = z.enum(['claude-code', 'codex']);
export type ConnectableAgent = z.infer<typeof ConnectableAgent>;
export const AgentLoginStatus = z.object({
  agent: ConnectableAgent,
  state: z.enum(['signed-in', 'signed-out', 'connecting', 'failed']),
  source: z.enum(['host', 'glimmervoid']).nullable(),
  verificationUrl: z.string().nullable(),
  userCode: z.string().nullable(),
  needsPastedCode: z.boolean(),
  reason: z.string().nullable(),
}).strict();
export type AgentLoginStatus = z.infer<typeof AgentLoginStatus>;
export const AgentLoginStatuses = z.array(AgentLoginStatus);
export const DeliveryFailure = z.object({ message: z.string(), failedAt: timestamp });
export type DeliveryFailure = z.infer<typeof DeliveryFailure>;
export const TelegramDeliveryStatus = z.object({
  setupWarning: nullableString,
  lastFailure: DeliveryFailure.nullable(),
});
export type TelegramDeliveryStatus = z.infer<typeof TelegramDeliveryStatus>;

export const SessionCardFields = z.object({
  id: sessionId,
  session: z.string(),
  taskTitle: TaskTitle.nullable().optional(),
  taskTitleIsCustom: z.boolean().optional(),
  path: z.string(),
  agent: z.string(),
  hasTerminal: z.boolean().optional(),
  state: SessionState,
  stateSince: timestamp,
  skipPerms: z.boolean(),
  saneYolo: z.boolean(),
  accountId: AgentAccountId.optional(),
  worktree: z.boolean(),
  workspace: z.boolean().optional(),
  resumeSessionId: nullableString,
  ephemeral: z.boolean().optional(),
  parent: ParentLink.optional(),
  attentionOwner: AttentionOwner.optional(),
  linkedPrs: z.array(LinkedPr).optional(),
  doneMeans: z.array(z.string()).optional(),
  agentDoneLines: z.array(AgentDoneLine).optional(),
  failureReason: z.string().nullable().optional(),
  modelSelection: ModelSelection.nullable().optional(),
  workingDirectory: z.string().optional(),
});
export type SessionCardFields = z.infer<typeof SessionCardFields>;

export const NotifyAlertGroup = z.object({
  id: z.number().int().positive(),
  isStart: z.boolean(),
  sessionIds: z.array(z.string()).min(1),
});
export type NotifyAlertGroup = z.infer<typeof NotifyAlertGroup>;

export const SessionStatusFields = z.object({
  transition: z.object({ from: SessionState, to: SessionState, event: z.string() }).optional(),
  stateSince: timestamp.optional(),
  workElapsedMs: z.number().nonnegative().optional(),
  workSince: timestamp.nullable().optional(),
  skipPerms: z.boolean().optional(),
  saneYolo: z.boolean().optional(),
  failureReason: z.string().optional(),
  snoozeCause: SnoozeCause.nullable().optional(),
  activeAgents: z.number().int().nonnegative().optional(),
  awaitingBackgroundTasks: z.boolean().optional(),
  isStopping: z.boolean().optional(),
  unseenOutcome: UnseenOutcome.nullable().optional(),
  accountId: AgentAccountId.nullable().optional(),
  pendingPromptKind: nullableString.optional(),
  usageLimit: UsageLimit.nullable().optional(),
  attentionNotes: z.array(AttentionNote).optional(),
  planGate: PlanGate.nullable().optional(),
  conversationApproval: ConversationApproval.nullable().optional(),
  terminalPrompt: TerminalPrompt.nullable().optional(),
  chatOutbox: z.array(ChatOutboxEntry).max(CHAT_OUTBOX_MAX_ENTRIES).optional(),
});
export type SessionStatusFields = z.infer<typeof SessionStatusFields>;

export const CONTROL_FRAME_ENVELOPE_BYTES = 4096;
export const CONTROL_FRAME_MAX_BYTES = CONTROL_FRAME_ENVELOPE_BYTES
  + WHITEBOARD_LIMITS.putBytes;

export const UpdateApplyRefusal = z.object({ reason: z.string(), message: z.string() });
export type UpdateApplyRefusal = z.infer<typeof UpdateApplyRefusal>;

export const InstallFlavor = z.enum(['npm-global', 'npx', 'clone', 'binary', 'homebrew', 'unknown']);
export type InstallFlavor = z.infer<typeof InstallFlavor>;
export const BINARY_SWITCH_FLAVORS: ReadonlySet<string> = new Set<InstallFlavor>(['npm-global', 'npx']);
export const STANDALONE_BINARY_PATH = '~/.glimmervoid/bin/glimmervoid';

export const updateStatusShape = {
  updateAvailable: z.boolean(),
  current: nullableString,
  latest: nullableString,
  currentSha: nullableString,
  latestSha: nullableString,
  releaseUrl: nullableString,
  command: z.string(),
  flavor: InstallFlavor,
  platform: z.string(),
  installedBranch: nullableString,
  upstream: nullableString,
  isTreeClean: z.boolean().nullable(),
  lastCheckAt: timestamp,
  channel: UpdateChannel,
  reason: nullableString,
  deprecation: nullableString,
  managedBy: nullableString,
  journalSummary: UpdateJournalSummary.nullable(),
  applyRefusal: UpdateApplyRefusal.nullable(),
};

export const UpdateStatus = z.object(updateStatusShape);
export type UpdateStatus = z.infer<typeof UpdateStatus>;

export const CLIENT_ERROR_NAME_MAX_CHARS = 128;
export const CLIENT_ERROR_STACK_MAX_CHARS = 8192;

export const ClientErrorReport = z.object({
  name: z.string().max(CLIENT_ERROR_NAME_MAX_CHARS),
  stack: z.string().max(CLIENT_ERROR_STACK_MAX_CHARS),
}).strict();
export type ClientErrorReport = z.infer<typeof ClientErrorReport>;

export const CLIENT_LOG_SCOPE_MAX_CHARS = 64;
export const CLIENT_LOG_TEXT_MAX_CHARS = 1000;
export const TELEMETRY_TEXT_MAX_CHARS = 512;

export const ClientLogReport = z.object({
  scope: z.string().min(1).max(CLIENT_LOG_SCOPE_MAX_CHARS),
  text: z.string().min(1).max(CLIENT_LOG_TEXT_MAX_CHARS),
}).strict();

const RECONNECT_TRIGGERS = Object.freeze(['long-hide', 'resumed', 'frozen', 'late-heartbeat', 'pong-missed', 'handshake-overdue', 'control-closed', 'tenant-woke'] as const);
export type ReconnectTrigger = (typeof RECONNECT_TRIGGERS)[number];
const DASHBOARD_ORIGIN_KINDS = Object.freeze(['local', 'tailnet', 'remote'] as const);
export const DashboardReconnectedProperties = z.object({
  trigger: z.enum(RECONNECT_TRIGGERS),
  ms_to_connected: z.number().int().nonnegative(),
  handshake_ms: z.number().int().nonnegative(),
  handshake_attempts: z.number().int().positive(),
  origin_kind: z.enum(DASHBOARD_ORIGIN_KINDS),
  hidden_ms: z.number().int().nonnegative().optional(),
  was_tenant_waking: z.boolean(),
}).strict();
export type DashboardReconnectedProperties = z.infer<typeof DashboardReconnectedProperties>;

const INSTALL_FAILURE_KINDS = Object.freeze(['tool-missing', 'folder-missing', 'failed', 'timed-out'] as const);
export const InstallFailureKind = z.enum(INSTALL_FAILURE_KINDS);
export type InstallFailureKind = z.infer<typeof InstallFailureKind>;
export const HeaderNoticeTone = z.enum(['error', 'warning']);
export type HeaderNoticeTone = z.infer<typeof HeaderNoticeTone>;
const NOTICE_IDS = Object.freeze(['header-error-notice', 'update-notice', 'post-turn-leftovers-notice', 'telemetry-notice', 'star-notice', 'push-notice'] as const);
export const NoticeId = z.enum(NOTICE_IDS);
export type NoticeId = z.infer<typeof NoticeId>;
export const NoticeTone = z.enum(['failed', 'warning']);
export type NoticeTone = z.infer<typeof NoticeTone>;
export const INSTALL_DETAIL_MAX_FOLDERS = 20;
export const INSTALL_DETAIL_MAX_OUTPUT_LINES = 20;
export const InstallDetail = z.object({
  folder: z.string(),
  command: z.string(),
  kind: InstallFailureKind,
  searchedPath: z.string(),
  outputTail: z.array(z.string()).max(INSTALL_DETAIL_MAX_OUTPUT_LINES),
});
export type InstallDetail = z.infer<typeof InstallDetail>;

export const DASHBOARD_TELEMETRY_EVENTS = Object.freeze(['view_shown', 'operator_action', 'onboarding_step', 'notice_shown', 'dashboard_reconnected'] as const);
export const DASHBOARD_VIEWS = Object.freeze(['focus', 'prs', 'usage', 'radar', 'display', 'boards', 'trace', 'benchmarks', 'packs', 'settings', 'more'] as const);
export const OPERATOR_ACTIONS_BY_SURFACE = Object.freeze({
  usage: ['sort', 'range', 'period', 'expand', 'refresh'],
  radar: ['report', 'open-session', 'resolve', 'suppress', 'archive-investigation', 'approve-fix', 'dismiss-fix'],
  onboarding: ['rescan', 'add-root-typed', 'add-root-suggested', 'clone-url', 'clone-github', 'create-repository', 'add-session', 'start-session', 'allow-notifications', 'skip-notifications', 'check-github-again', 'save-github-teams', 'save-github-org', 'save-lane-read-token', 'save-review-skill'],
  reviews: ['open-session', 'approve', 'approve-only', 'comment', 'request-changes', 'discard', 'requeue', 'restore', 'resolve-thread', 'merge', 'keep-mergeable', 'merge-when-ready', 'refresh', 'pr-flow-dismiss', 'pr-flow-fix-local', 'pr-flow-undo', 'pr-flow-save-rule', 'pr-flow-approve', 'pr-flow-run'],
  star: ['shown', 'open', 'dismiss'],
  'phone-keys': ['more', 'esc', 'left', 'up', 'down', 'right', 'arrow-pad', 'enter', 'attach', 'keyboard', 'alt', 'ctrl', 'tab', 'shift-tab', 'slash', 'pipe', 'tilde', 'dash', 'q', 'paste', 'select', 'copy-screen', 'copy-output'],
} as const);
export const ONBOARDING_STEPS = Object.freeze(['agent', 'repo_roots', 'notifications', 'first_session'] as const);
export const ONBOARDING_STEP_STATES = Object.freeze(['current', 'done'] as const);
export type OnboardingStepReport = { step: (typeof ONBOARDING_STEPS)[number]; state: (typeof ONBOARDING_STEP_STATES)[number] };
export const OPERATOR_SURFACES = Object.freeze(['usage', 'radar', 'onboarding', 'reviews', 'star', 'phone-keys'] as const);
export type OperatorSurface = (typeof OPERATOR_SURFACES)[number];
export type OperatorAction = { [Surface in OperatorSurface]: (typeof OPERATOR_ACTIONS_BY_SURFACE)[Surface][number] }[OperatorSurface];
export type OperatorActionOf<Surface extends OperatorSurface> = (typeof OPERATOR_ACTIONS_BY_SURFACE)[Surface][number];
