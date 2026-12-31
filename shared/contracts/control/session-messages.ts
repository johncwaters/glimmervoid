import { z } from 'zod';
import { PLAN_GATE_FEEDBACK_MAX_CHARS, PlanDecision, PlanId } from '../plan-gate.ts';
import { AnsweredTerminalPrompt } from '../terminal-prompt.ts';
import { MergeStatus, SessionNameSource, SessionSnapshot, SessionState, TaskTitle } from '../session.ts';
import { LinkedPr } from '../my-prs.ts';
import { WakeId, WakeView } from '../wakes.ts';
import { ModelSelection } from '../agent-models.ts';
import { StartPicks } from '../start-picks.ts';
import { AgentAccountId } from '../agent-accounts.ts';
import { AgeFileRemove, AgeFileUpdate, ProjectApprovals, SecretDecision, SecretName, SecretRequestCard, SecretRevoke, SecretSourceTestResult } from '../secrets.ts';
import { requestId, sessionId, KeptWorkPath, PullRequestKey, loose, looseCollection, looseMutatingReply, openObject, nullableString, timestamp, optionalError, SessionCardFields, NotifyAlertGroup, SessionStatusFields } from './control-fields.ts';

const restartClientShape = { id: sessionId, force: z.unknown().optional(), fresh: z.unknown().optional(), conversationId: z.string().optional(), requestId };

const SESSION_TRANSFER_MAX_BUNDLE_BASE64_CHARS = 1_400_000;
const SESSION_TRANSFER_HANDOFF_MAX_CHARS = 12_000;

const SessionTransferPayload = z.strictObject({
  repositoryKey: z.string().min(1).max(200),
  sessionName: z.string().min(1).max(200),
  agent: z.string().min(1).max(64),
  dangerouslySkipPermissions: z.boolean(),
  saneYolo: z.boolean(),
  branch: z.string().max(200).nullable(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  hasWip: z.boolean(),
  bundleBase64: z.string().max(SESSION_TRANSFER_MAX_BUNDLE_BASE64_CHARS).nullable(),
  handoffPrompt: z.string().max(SESSION_TRANSFER_HANDOFF_MAX_CHARS).nullable(),
});

export const sessionClientVariants = [
  loose('list-start-picks', { requestId }),
  loose('restart', restartClientShape),
  loose('force-restart', restartClientShape),
  loose('kill', { id: sessionId, force: z.unknown().optional(), requestId }),
  loose('start-session', { id: sessionId, force: z.unknown().optional(), requestId }),
  loose('snooze-session', { id: sessionId, force: z.unknown().optional(), requestId }),
  loose('add-session', {
    name: z.string(),
    path: z.string(),
    cloneUrl: z.string().max(2048).optional(),
    repos: z.array(z.string()).optional(),
    agent: z.string().optional(),
    dangerouslySkipPermissions: z.boolean().optional(),
    saneYolo: z.boolean().optional(),
    runInPlace: z.boolean().optional(),
    accountId: AgentAccountId.nullable().optional(),
    resumeSessionId: z.string().optional(),
    prompt: z.string().max(4000).optional(),
    setup: ModelSelection.optional(),
    requestId,
  }),
  loose('quick-session', { id: sessionId, requestId }),
  loose('remove-session', { id: sessionId, force: z.unknown().optional(), checkOnly: z.boolean().optional(), discardWork: z.boolean().optional(), confirmedKeptPaths: z.array(z.string()).optional(), requestId }),
  loose('list-conversations', { id: sessionId, requestId }),
  loose('resume-conversation', { id: sessionId, conversationId: z.string(), requestId }),
  loose('rename-session', { id: sessionId, newName: z.string(), requestId }),
  loose('get-workspace-repos', { id: sessionId, requestId }),
  loose('set-workspace-repos', { id: sessionId, repos: z.array(z.string()), requestId }),
  loose('set-session-title', { id: sessionId, title: TaskTitle, requestId }),
  loose('link-session-pr', { id: sessionId, key: PullRequestKey, requestId }),
  loose('unlink-session-pr', { id: sessionId, key: PullRequestKey, requestId }),
  loose('cancel-wake', { id: sessionId, wake: WakeId, requestId }),
  loose('dismiss', { id: sessionId, force: z.unknown().optional(), expectedState: SessionState.optional(), requestId }),
  loose('plan-decision', { id: sessionId, planId: PlanId, decision: PlanDecision, feedback: z.string().max(PLAN_GATE_FEEDBACK_MAX_CHARS).optional(), requestId }),
  loose('answer-terminal-prompt', { id: sessionId, ...AnsweredTerminalPrompt.shape, requestId }),
  loose('switch-session-account', { id: sessionId, accountId: AgentAccountId.nullable(), requestId }),
  loose('switch-session-model', { id: sessionId, setup: ModelSelection, requestId }),
  loose('export-session-transfer', { id: sessionId, requestId }),
  loose('import-session-transfer', { transfer: SessionTransferPayload, setup: ModelSelection.optional(), requestId }),
  loose('secret-decision', { ...SecretDecision.shape, requestId }),
  loose('secret-revoke', { ...SecretRevoke.shape, requestId }),
  loose('age-file-remove', { ...AgeFileRemove.shape, requestId }),
  loose('age-file-update', { ...AgeFileUpdate.shape, requestId }),
  loose('secret-source-test', { requestId, lookIn: z.string() }),
] as const;

export const sessionServerVariants = [
  looseCollection('snapshot', {
    sessions: z.array(SessionSnapshot),
    serverBuild: nullableString,
  }),
  loose('start-picks', { requestId, picks: StartPicks }),
  looseMutatingReply('session-action-result', { requestId, id: sessionId.optional(), ok: z.boolean(), error: optionalError }),
  looseMutatingReply('add-session-result', { requestId, ok: z.boolean(), error: optionalError, reason: z.enum(['not-git']).optional(), sessionId: z.string().optional() }),
  looseMutatingReply('switch-session-account-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError, needsSignIn: z.boolean().optional() }),
  looseMutatingReply('switch-session-model-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  loose('export-session-transfer-result', { requestId, id: sessionId, ok: z.boolean(), transfer: SessionTransferPayload.optional(), error: optionalError }),
  looseMutatingReply('import-session-transfer-result', { requestId, ok: z.boolean(), sessionId: z.string().optional(), error: optionalError }),
  looseMutatingReply('remove-session-result', { requestId, ok: z.boolean(), error: optionalError, canDiscardWork: z.boolean().optional(), keptPaths: z.array(KeptWorkPath).optional() }),
  loose('workspace-repos', { requestId, id: sessionId, ok: z.boolean(), repos: z.array(z.string()), error: optionalError }),
  looseMutatingReply('set-workspace-repos-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseCollection('session-status', { id: sessionId, session: z.string(), timestamp, ...SessionStatusFields.shape }),
  looseCollection('session-added', SessionCardFields.shape),
  looseCollection('session-modified', SessionCardFields.shape),
  looseCollection('session-removed', { id: sessionId, session: z.string() }),
  loose('session-close-confirm', { id: sessionId, mergeStatus: MergeStatus }),
  looseCollection('session-renamed', { id: sessionId, newName: z.string(), nameSource: SessionNameSource }),
  looseCollection('session-prs', { id: sessionId, linkedPrs: z.array(LinkedPr) }),
  looseCollection('session-wakes', { id: sessionId, wakes: z.array(WakeView) }),
  looseCollection('session-git', { id: sessionId, worktree: z.boolean() }),
  loose('notify', {
    session: z.string(),
    category: z.string(),
    message: z.string(),
    escalationCount: z.number().int().nonnegative(),
    group: NotifyAlertGroup.optional(),
  }),
  loose('post-turn-leftovers', { repositories: z.array(z.string()), command: z.string() }),
  loose('error', { id: sessionId.optional(), message: z.string(), requestId, scope: z.string().optional() }),
  loose('session-error', { id: sessionId.optional(), session: z.string(), message: z.string(), scope: z.string().optional() }),
  loose('conversations', {
    requestId,
    id: nullableString,
    current: nullableString.optional(),
    conversations: z.array(openObject({
      id: z.string(),
      title: z.string(),
      cwd: z.string(),
      worktreePath: z.string(),
      worktreeName: z.string(),
      gitBranch: nullableString,
      mtime: timestamp,
    })),
    error: z.string().optional(),
  }),
  looseMutatingReply('resume-conversation-ack', {
    id: sessionId.optional(),
    resumeSessionId: nullableString.optional(),
    ok: z.boolean(),
    error: z.string().optional(),
    requestId,
  }),
  looseCollection('session-secret-request', { id: sessionId, card: SecretRequestCard.nullable() }),
  looseCollection('secret-requests-snapshot', { requests: z.record(z.string(), SecretRequestCard) }),
  looseCollection('secret-approvals', { projects: z.array(ProjectApprovals), ageFileNames: z.array(SecretName) }),
  loose('secret-source-test-result', { requestId, ...SecretSourceTestResult.shape }),
] as const;
