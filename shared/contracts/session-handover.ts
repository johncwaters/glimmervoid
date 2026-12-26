import { z } from 'zod';
import { ChatOutboxEntry, SessionState, UnseenOutcome, UsageLimit } from './session.ts';

const SESSION_HANDOVER_VERSION = 1;
const AGENT_LAUNCH_VERSION = 1;

const EpochMs = z.number().nonnegative();
const Token = z.string().min(1).nullable();

const BackgroundWork = z.strictObject({
  agents: z.array(z.strictObject({ id: z.string(), startedAtMs: EpochMs })),
  declaredTasks: z.array(z.strictObject({ id: z.string().nullish(), type: z.string().nullish() })).nullable(),
  launchedTasks: z.array(z.strictObject({ taskId: z.string(), isService: z.boolean() })),
  wakeups: z.array(z.strictObject({ key: z.string(), kind: z.string(), fireAt: EpochMs.nullable(), reason: z.string().nullable(), ts: EpochMs })),
});

const OpenTerminalAsks = z.strictObject({
  calls: z.array(z.strictObject({ toolName: z.string(), toolInput: z.record(z.string(), z.unknown()), agentKey: z.string() })),
  hasUnreadablePrompt: z.boolean(),
  isAnswerable: z.boolean(),
});

const NotifyCycle = z.strictObject({
  phase: z.enum(['operator', 'news-running', 'news-finished']),
  unseenOutcomeBefore: UnseenOutcome.nullable(),
  firedCategories: z.array(z.string()),
});

const HeldTurnEnd = z.strictObject({
  source: z.string().nullish(),
  signal: z.string(),
  confidence: z.string(),
  state: SessionState,
  ts: EpochMs,
  hadWorkAtHold: z.boolean(),
});

const SessionHandover = z.strictObject({
  version: z.literal(SESSION_HANDOVER_VERSION),
  launchVersion: z.literal(AGENT_LAUNCH_VERSION),
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  path: z.string().min(1),
  dangerouslySkipPermissions: z.boolean(),
  tokens: z.strictObject({ agent: Token, commitSigning: Token, gitCredential: Token }),
  hooks: z.strictObject({
    token: Token,
    hasSettings: z.boolean(),
    generatedHome: z.string().nullable(),
    arePromptKeysRebound: z.boolean(),
    isSaneYoloActive: z.boolean(),
    wereSeen: z.boolean(),
  }),
  account: z.strictObject({ id: z.string().nullable(), sinceMs: EpochMs.nullable(), folder: z.string().nullable() }),
  scopeUnit: z.string().nullable(),
  size: z.strictObject({ cols: z.number().int().positive(), rows: z.number().int().positive() }),
  state: SessionState,
  clock: z.strictObject({ stateSince: EpochMs, firstTurnSince: EpochMs.nullable(), workElapsedMs: EpochMs, workSince: EpochMs.nullable() }),
  promptPhase: z.enum(['awaiting-first-prompt', 'prompted']),
  startupSignals: z.array(z.enum(['output', 'ready'])),
  pendingPrompt: z.strictObject({ kind: z.string().nullable(), toolName: z.string().nullable() }),
  openTerminalAsks: OpenTerminalAsks,
  usageLimit: UsageLimit.nullable(),
  unseenOutcome: UnseenOutcome.nullable(),
  notifyCycle: NotifyCycle,
  conversationId: z.string().nullable(),
  transcriptPath: z.string().nullable(),
  chatOutbox: z.array(ChatOutboxEntry),
  backgroundWork: BackgroundWork,
  heldTurnEnd: HeldTurnEnd.nullable(),
});

type SessionHandover = z.infer<typeof SessionHandover>;

export { AGENT_LAUNCH_VERSION, SESSION_HANDOVER_VERSION, SessionHandover };
