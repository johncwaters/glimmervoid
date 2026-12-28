import { SHELL_AGENT_ID } from '../../../shared/contracts/config.ts';
import {
  DIRECTOR_DEFAULTS,
  DIRECTOR_MAX_LESSONS,
  DIRECTOR_MAX_PROPOSALS,
  DirectorSettings,
} from '../../../shared/contracts/director.ts';
import type {
  DirectorEvalResult,
  DirectorLesson,
  DirectorMode,
  DirectorPersistedState,
  DirectorProposal,
  DirectorProposalDecision,
  DirectorProposalStatus,
  DirectorScope,
} from '../../../shared/contracts/director.ts';
import { STATES, type SessionState } from '../../../shared/states.ts';
import type { PlanLimitsVendor } from '../../../shared/contracts/plan-limit-readings.ts';
import { buildLessonEntry, normalizeProjectKey } from './director-lessons-core.ts';

export {
  applicableLessonsForProject,
  buildLessonEntry,
  computeLessonDelta,
  hashLessonList,
  normalizeProjectKey,
  pruneSessionLessonMemory,
} from './director-lessons-core.ts';
export type { BuildLessonOptions, LessonDeltaResult } from './director-lessons-core.ts';

export type DirectorSupervisorState = 'disabled' | 'learning' | 'autonomous' | 'usage_paused';

export interface ResolvedDirectorConfig {
  enabled: boolean;
  mode: DirectorMode;
  scope: DirectorScope;
  pinnedSessionIds: readonly string[];
  selectedProjects: readonly string[];
  learningGoal: number;
  usageThresholdPercent: number;
  maxNudgesPerSession: number;
  cooldownSeconds: number;
}

export interface DirectorLimitWindow {
  pct: number | null;
  resetsAtMs: number | null;
}

export interface DirectorPlanLimitReading {
  vendor: PlanLimitsVendor;
  accountId: string | null;
  fiveHour?: DirectorLimitWindow | null;
  sevenDay?: DirectorLimitWindow | null;
  buckets?: readonly { fiveHour?: DirectorLimitWindow | null; sevenDay?: DirectorLimitWindow | null }[];
}

export interface DirectorLimitedSessionHint {
  agent: string;
  accountId: string | null;
  resetsAtMs: number | null;
}

export interface UsageGuardInput {
  agentId: string;
  accountId: string | null;
  usageThresholdPercent: number;
  sessionUsageLimitResetsAtMs: number | null;
  isWaitingOnRateLimit: boolean;
  planLimits: readonly DirectorPlanLimitReading[];
  limitedSessions: readonly DirectorLimitedSessionHint[];
  nowMs: number;
}

export interface UsageGuardResult {
  paused: boolean;
  reason: string | null;
  highestUsedPercent: number | null;
}

export interface DirectorSessionFacts {
  id: string;
  name: string;
  path: string;
  agentId: string;
  ephemeral: boolean;
  state: SessionState;
  hasPendingPaste: boolean;
  isDeliveryInFlight: boolean;
  hasOperatorDraft: boolean;
  hasPendingProposal: boolean;
  nudgesSent: number;
  lastNudgeAtMs: number | null;
}

export interface DirectorEligibilityInput {
  config: ResolvedDirectorConfig;
  session: DirectorSessionFacts;
  pinnedSessionIds: ReadonlySet<string>;
  selectedProjectSet: ReadonlySet<string>;
  usageGuard: UsageGuardResult;
  nowMs: number;
}

export type DirectorEligibilityRefusalReason =
  | 'disabled'
  | 'ephemeral-or-lane'
  | 'shell-session'
  | 'director-self'
  | 'waiting-state'
  | 'not-stopped'
  | 'pending-paste'
  | 'delivery-in-flight'
  | 'operator-draft'
  | 'out-of-scope'
  | 'usage-guard'
  | 'max-nudges-reached'
  | 'cooldown-active'
  | 'proposal-pending';

export type DirectorEligibilityDecision =
  | { eligible: true }
  | { eligible: false; reason: DirectorEligibilityRefusalReason };

export interface ProposalDecisionInput {
  proposalId: string;
  decision: DirectorProposalDecision;
  editedPrompt?: string;
  lessonNote?: string;
  learningGoal: number;
  currentMode: DirectorMode;
  nowMs: number;
  makeLessonId: () => string;
}

export interface ProposalDecisionOutcome {
  ok: boolean;
  error?: string;
  nextState: DirectorPersistedState;
  deliverPrompt: string | null;
  targetSessionId: string | null;
  hasGraduatedToAutonomous: boolean;
  recordedLesson: DirectorLesson | null;
}

export interface TurnActionInput {
  mode: DirectorMode;
  evalResult: DirectorEvalResult;
  usageGuard: UsageGuardResult;
}

export type TurnActionDecision =
  | { kind: 'defer'; reason: string }
  | { kind: 'propose'; prompt: string; reason: string; confidence: 'high' | 'medium' }
  | { kind: 'auto-send'; prompt: string; reason: string };

const DIRECTOR_SESSION_PREFIX = 'director:';
const VENDOR_BY_AGENT: Readonly<Record<string, PlanLimitsVendor>> = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
});
const STATUS_BY_DECISION: Readonly<Record<DirectorProposalDecision, DirectorProposalStatus>> = Object.freeze({
  approve: 'approved',
  skip: 'skipped',
  reject: 'rejected',
});

export const INITIAL_DIRECTOR_STATE: DirectorPersistedState = Object.freeze({
  version: 1,
  approvalsCount: 0,
  lastScanAt: null,
  lessons: [],
  proposals: [],
  sessionLessonMemory: {},
});

export function readDirectorConfig(rawConfig: unknown): ResolvedDirectorConfig {
  const parsed = DirectorSettings.safeParse(rawConfig);
  if (!parsed.success || !parsed.data) {
    return {
      ...DIRECTOR_DEFAULTS,
      pinnedSessionIds: [...DIRECTOR_DEFAULTS.pinnedSessionIds],
      selectedProjects: [...DIRECTOR_DEFAULTS.selectedProjects],
    };
  }
  const settings = parsed.data;
  return {
    enabled: settings.enabled ?? DIRECTOR_DEFAULTS.enabled,
    mode: settings.mode ?? DIRECTOR_DEFAULTS.mode,
    scope: settings.scope ?? DIRECTOR_DEFAULTS.scope,
    pinnedSessionIds: settings.pinnedSessionIds ?? [...DIRECTOR_DEFAULTS.pinnedSessionIds],
    selectedProjects: settings.selectedProjects ?? [...DIRECTOR_DEFAULTS.selectedProjects],
    learningGoal: settings.learningGoal ?? DIRECTOR_DEFAULTS.learningGoal,
    usageThresholdPercent: settings.usageThresholdPercent ?? DIRECTOR_DEFAULTS.usageThresholdPercent,
    maxNudgesPerSession: settings.maxNudgesPerSession ?? DIRECTOR_DEFAULTS.maxNudgesPerSession,
    cooldownSeconds: settings.cooldownSeconds ?? DIRECTOR_DEFAULTS.cooldownSeconds,
  };
}

export function deriveSupervisorState(config: ResolvedDirectorConfig, isUsageGuardPaused: boolean): DirectorSupervisorState {
  if (!config.enabled) return 'disabled';
  if (isUsageGuardPaused) return 'usage_paused';
  return config.mode;
}

function normalizedAccountId(accountId: string | null | undefined): string {
  return accountId ?? '';
}

function windowPercentIfActive(window: { pct: number | null; resetsAtMs: number | null } | null | undefined, nowMs: number): number | null {
  if (!window || window.pct === null) return null;
  if (window.resetsAtMs !== null && window.resetsAtMs <= nowMs) return null;
  return window.pct;
}

function hasActiveLimitedSession(
  limitedSessions: readonly DirectorLimitedSessionHint[],
  agentId: string,
  targetAccount: string,
  nowMs: number,
): boolean {
  return limitedSessions.some((limited) => (
    limited.agent === agentId
    && normalizedAccountId(limited.accountId) === targetAccount
    && (limited.resetsAtMs === null || limited.resetsAtMs > nowMs)
  ));
}

function highestPercentInReading(reading: DirectorPlanLimitReading, nowMs: number): number | null {
  let highest: number | null = null;
  const windows = [
    reading.fiveHour,
    reading.sevenDay,
    ...(reading.buckets ?? []).flatMap((bucket) => [bucket.fiveHour, bucket.sevenDay]),
  ];
  for (const window of windows) {
    const percent = windowPercentIfActive(window, nowMs);
    if (percent === null) continue;
    if (highest === null || percent > highest) highest = percent;
  }
  return highest;
}

function highestVendorPlanPercent(
  planLimits: readonly DirectorPlanLimitReading[],
  vendor: PlanLimitsVendor,
  targetAccount: string,
  nowMs: number,
): number | null {
  let highestUsedPercent: number | null = null;
  for (const reading of planLimits) {
    if (reading.vendor !== vendor) continue;
    if (normalizedAccountId(reading.accountId) !== targetAccount) continue;
    const readingPercent = highestPercentInReading(reading, nowMs);
    if (readingPercent === null) continue;
    if (highestUsedPercent === null || readingPercent > highestUsedPercent) highestUsedPercent = readingPercent;
  }
  return highestUsedPercent;
}

export function evaluateUsageGuard(input: UsageGuardInput): UsageGuardResult {
  if (input.isWaitingOnRateLimit) {
    return { paused: true, reason: 'Session is waiting on an account rate limit.', highestUsedPercent: 100 };
  }
  if (input.sessionUsageLimitResetsAtMs !== null && input.sessionUsageLimitResetsAtMs > input.nowMs) {
    return { paused: true, reason: 'Session has an active usage limit hold.', highestUsedPercent: 100 };
  }
  const targetAccount = normalizedAccountId(input.accountId);
  if (hasActiveLimitedSession(input.limitedSessions, input.agentId, targetAccount, input.nowMs)) {
    return { paused: true, reason: `Account for ${input.agentId} is currently rate-limited.`, highestUsedPercent: 100 };
  }

  const vendor = VENDOR_BY_AGENT[input.agentId];
  if (!vendor) return { paused: false, reason: null, highestUsedPercent: null };

  const highestUsedPercent = highestVendorPlanPercent(input.planLimits, vendor, targetAccount, input.nowMs);
  if (highestUsedPercent !== null && highestUsedPercent >= input.usageThresholdPercent) {
    return {
      paused: true,
      reason: `Account usage (${Math.round(highestUsedPercent)}%) reached threshold (${input.usageThresholdPercent}%).`,
      highestUsedPercent,
    };
  }
  return { paused: false, reason: null, highestUsedPercent };
}

function isSessionInScope(
  scope: DirectorScope,
  session: Pick<DirectorSessionFacts, 'id' | 'name' | 'path'>,
  pinnedSessionIds: ReadonlySet<string>,
  selectedProjectSet: ReadonlySet<string>,
): boolean {
  if (scope === 'all') return true;
  if (scope === 'pinned') return pinnedSessionIds.has(session.id);
  const normalizedPath = normalizeProjectKey(session.path);
  return selectedProjectSet.has(session.id) || selectedProjectSet.has(normalizedPath);
}

function sessionSafetyRefusal(session: DirectorSessionFacts): DirectorEligibilityRefusalReason | null {
  if (session.id.startsWith(DIRECTOR_SESSION_PREFIX)) return 'director-self';
  if (session.ephemeral) return 'ephemeral-or-lane';
  if (session.agentId === SHELL_AGENT_ID) return 'shell-session';
  if (session.state === STATES.WAITING) return 'waiting-state';
  if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return 'not-stopped';
  if (session.hasPendingPaste) return 'pending-paste';
  if (session.isDeliveryInFlight) return 'delivery-in-flight';
  if (session.hasOperatorDraft) return 'operator-draft';
  return null;
}

export function decideDirectorEligibility(input: DirectorEligibilityInput): DirectorEligibilityDecision {
  const { config, session, pinnedSessionIds, selectedProjectSet, usageGuard, nowMs } = input;
  if (!config.enabled) return { eligible: false, reason: 'disabled' };
  const safetyRefusal = sessionSafetyRefusal(session);
  if (safetyRefusal !== null) return { eligible: false, reason: safetyRefusal };
  if (!isSessionInScope(config.scope, session, pinnedSessionIds, selectedProjectSet)) {
    return { eligible: false, reason: 'out-of-scope' };
  }
  if (usageGuard.paused) return { eligible: false, reason: 'usage-guard' };
  if (session.hasPendingProposal) return { eligible: false, reason: 'proposal-pending' };
  if (session.nudgesSent >= config.maxNudgesPerSession) return { eligible: false, reason: 'max-nudges-reached' };
  if (session.lastNudgeAtMs !== null && nowMs - session.lastNudgeAtMs < config.cooldownSeconds * 1000) {
    return { eligible: false, reason: 'cooldown-active' };
  }
  return { eligible: true };
}

export function decideDirectorTurnAction(input: TurnActionInput): TurnActionDecision {
  if (input.usageGuard.paused) {
    return { kind: 'defer', reason: input.usageGuard.reason ?? 'Usage guard active.' };
  }
  if (input.evalResult.action === 'defer') {
    return { kind: 'defer', reason: input.evalResult.reason };
  }
  if (input.mode === 'autonomous' && input.evalResult.confidence === 'high') {
    return { kind: 'auto-send', prompt: input.evalResult.prompt, reason: input.evalResult.reason };
  }
  return {
    kind: 'propose',
    prompt: input.evalResult.prompt,
    reason: input.evalResult.reason,
    confidence: input.evalResult.confidence,
  };
}

function decisionFailure(state: DirectorPersistedState, error: string): ProposalDecisionOutcome {
  return {
    ok: false,
    error,
    nextState: state,
    deliverPrompt: null,
    targetSessionId: null,
    hasGraduatedToAutonomous: false,
    recordedLesson: null,
  };
}

export function applyProposalDecision(
  state: DirectorPersistedState,
  input: ProposalDecisionInput,
): ProposalDecisionOutcome {
  const proposal = state.proposals.find((candidate) => candidate.id === input.proposalId);
  if (!proposal) return decisionFailure(state, 'Proposal not found.');
  if (proposal.status !== 'pending') return decisionFailure(state, `Proposal is already ${proposal.status}.`);

  const nextStatus = STATUS_BY_DECISION[input.decision];
  const finalPrompt = input.editedPrompt?.trim() || proposal.proposedPrompt;
  const updatedProposals = state.proposals.map((candidate) => (
    candidate.id === proposal.id
      ? { ...candidate, proposedPrompt: finalPrompt, status: nextStatus, decidedAt: input.nowMs }
      : candidate
  ));

  const approvalsCount = input.decision === 'approve' ? state.approvalsCount + 1 : state.approvalsCount;
  const nextLessons = [...state.lessons];
  const trimmedNote = input.lessonNote?.trim() ?? '';
  let recordedLesson: DirectorLesson | null = null;
  if (input.decision !== 'skip' && trimmedNote.length > 0 && nextLessons.length < DIRECTOR_MAX_LESSONS) {
    const source = input.decision === 'approve' ? 'approval' : 'rejection';
    recordedLesson = buildLessonEntry({
      id: input.makeLessonId(),
      scope: 'project',
      projectPath: proposal.projectPath,
      text: trimmedNote,
      source,
      nowMs: input.nowMs,
    });
    nextLessons.unshift(recordedLesson);
  }

  const hasGraduatedToAutonomous = input.decision === 'approve'
    && input.currentMode === 'learning'
    && approvalsCount >= input.learningGoal;

  return {
    ok: true,
    nextState: {
      ...state,
      approvalsCount,
      lessons: nextLessons.slice(0, DIRECTOR_MAX_LESSONS),
      proposals: updatedProposals.slice(0, DIRECTOR_MAX_PROPOSALS),
    },
    deliverPrompt: input.decision === 'approve' ? finalPrompt : null,
    targetSessionId: proposal.sessionId,
    hasGraduatedToAutonomous,
    recordedLesson,
  };
}

export function withNewProposal(
  state: DirectorPersistedState,
  proposal: DirectorProposal,
): DirectorPersistedState {
  const remaining = state.proposals.filter((candidate) => !(candidate.sessionId === proposal.sessionId && candidate.status === 'pending'));
  return {
    ...state,
    proposals: [proposal, ...remaining].slice(0, DIRECTOR_MAX_PROPOSALS),
  };
}
