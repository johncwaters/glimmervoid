import type { DeliveryOutcome, DeliverySettlement } from '../../session/core/input-delivery-core.ts';
import type { DirectorProposal } from '../../shared/contracts/director.ts';
import { STATES } from '../../shared/states.ts';
import {
  applyProposalDecision,
  decideDirectorEligibility,
  evaluateUsageGuard,
  normalizeProjectKey,
  readDirectorConfig,
} from './core/director-core.ts';
import type {
  DirectorEligibilityDecision,
  DirectorLimitedSessionHint,
  ResolvedDirectorConfig,
  UsageGuardResult,
} from './core/director-core.ts';
import type {
  DirectorActionOutcome,
  DirectorDecideProposalInput,
  DirectorRuntime,
  DirectorSession,
} from './director-types.ts';

const EVALUATION_LANE_AGENT_ID = 'claude-code';

interface DeliveryCallbacks {
  persistState: (runtime: DirectorRuntime) => void;
  broadcastState: (runtime: DirectorRuntime) => void;
}

export function currentConfigOf(runtime: DirectorRuntime): ResolvedDirectorConfig {
  return readDirectorConfig(runtime.deps.getConfig().director);
}

function hasUnsentPasteOrDraft(session: DirectorSession): boolean {
  return session.hasPendingPaste() || session.hasUnsentComposerText?.() === true;
}

export function canSafelyDeliverNow(session: DirectorSession): boolean {
  if (session._destroyed || session.ephemeral) return false;
  if (session.state === STATES.WAITING) return false;
  if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return false;
  return !hasUnsentPasteOrDraft(session) && !session.isDeliveryInFlight();
}

function checkUsageGuardFor(runtime: DirectorRuntime, session: DirectorSession): UsageGuardResult {
  const config = currentConfigOf(runtime);
  const limitedSessions: DirectorLimitedSessionHint[] = runtime.deps.listSessions()
    .filter((candidate) => candidate.isWaitingOnRateLimit || candidate._usageLimit !== null)
    .map((candidate) => ({
      agent: candidate.agentId,
      accountId: candidate.accountIdInUse,
      resetsAtMs: candidate._usageLimit?.resetsAtMs ?? null,
    }));
  const planLimits = runtime.deps.readPlanLimits();
  const timestampMs = runtime.nowMs();
  const sessionGuard = evaluateUsageGuard({
    agentId: session.agentId,
    accountId: session.accountIdInUse,
    usageThresholdPercent: config.usageThresholdPercent,
    sessionUsageLimitResetsAtMs: session._usageLimit?.resetsAtMs ?? null,
    isWaitingOnRateLimit: session.isWaitingOnRateLimit,
    planLimits,
    limitedSessions,
    nowMs: timestampMs,
  });
  if (sessionGuard.paused) {
    runtime.lastUsageGuard = sessionGuard;
    return sessionGuard;
  }
  if (session.agentId !== EVALUATION_LANE_AGENT_ID || session.accountIdInUse !== null) {
    const laneGuard = evaluateUsageGuard({
      agentId: EVALUATION_LANE_AGENT_ID,
      accountId: null,
      usageThresholdPercent: config.usageThresholdPercent,
      sessionUsageLimitResetsAtMs: null,
      isWaitingOnRateLimit: false,
      planLimits,
      limitedSessions,
      nowMs: timestampMs,
    });
    if (laneGuard.paused) {
      runtime.lastUsageGuard = laneGuard;
      return laneGuard;
    }
  }
  runtime.lastUsageGuard = sessionGuard;
  return sessionGuard;
}

export function checkEligibilityFor(
  runtime: DirectorRuntime,
  session: DirectorSession,
  ignorePendingProposal = false,
): { eligibility: DirectorEligibilityDecision; usageGuard: UsageGuardResult } {
  const config = currentConfigOf(runtime);
  const usageGuard = checkUsageGuardFor(runtime, session);
  const counter = runtime.countersBySession.get(session.id) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  const hasPendingProposal = ignorePendingProposal
    ? false
    : runtime.persisted.proposals.some((proposal) => proposal.sessionId === session.id && proposal.status === 'pending');
  const selectedProjectSet = new Set(config.selectedProjects.map((entry) => (entry.includes('/') || entry.includes('\\') ? normalizeProjectKey(entry) : entry)));
  const eligibility = decideDirectorEligibility({
    config,
    session: {
      id: session.id,
      name: session.name,
      path: session.path,
      agentId: session.agentId,
      ephemeral: session.ephemeral,
      state: session.state,
      hasPendingPaste: hasUnsentPasteOrDraft(session),
      isDeliveryInFlight: session.isDeliveryInFlight(),
      hasOperatorDraft: false,
      hasPendingProposal,
      nudgesSent: counter.nudgesSent,
      lastNudgeAtMs: counter.lastNudgeAtMs,
    },
    pinnedSessionIds: new Set(config.pinnedSessionIds),
    selectedProjectSet,
    usageGuard,
    nowMs: runtime.nowMs(),
  });
  return { eligibility, usageGuard };
}

export function recordNudge(runtime: DirectorRuntime, sessionId: string, timestampMs: number): void {
  const previous = runtime.countersBySession.get(sessionId) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  runtime.countersBySession.set(sessionId, { nudgesSent: previous.nudgesSent + 1, lastNudgeAtMs: timestampMs });
}

function recordCooldownOnly(runtime: DirectorRuntime, sessionId: string, timestampMs: number): void {
  const previous = runtime.countersBySession.get(sessionId) ?? { nudgesSent: 0, lastNudgeAtMs: null };
  runtime.countersBySession.set(sessionId, { ...previous, lastNudgeAtMs: timestampMs });
}

function isSubmissionStillValid(runtime: DirectorRuntime, session: DirectorSession, expectedGeneration: number): boolean {
  if (runtime.lifecycle === 'stopped' || !currentConfigOf(runtime).enabled) return false;
  if ((runtime.turnGenerationBySession.get(session.id) ?? 0) !== expectedGeneration) return false;
  return session.state === STATES.IDLE || session.state === STATES.COMPLETE;
}

export function deliverPromptAndAwaitSettlement(
  runtime: DirectorRuntime,
  session: DirectorSession,
  prompt: string,
  expectedGeneration: number,
): Promise<{ ok: boolean; reason?: string }> {
  return new Promise((resolve) => {
    let isSettled = false;
    const finish = (outcome: { ok: boolean; reason?: string }) => {
      if (isSettled) return;
      isSettled = true;
      resolve(outcome);
    };
    const delivery: DeliveryOutcome = session.deliver(prompt, {
      when: 'idle',
      submit: true,
      origin: 'system',
      shouldSubmit: () => isSubmissionStillValid(runtime, session, expectedGeneration),
      onSettled: (settlement: DeliverySettlement) => {
        finish(settlement === 'submitted' ? { ok: true } : { ok: false, reason: settlement });
      },
    });
    if (!delivery.ok) {
      finish({ ok: false, reason: delivery.reason });
      return;
    }
    if (!session.isDeliveryInFlight()) finish({ ok: true });
  });
}

async function deliverApprovedProposal(
  runtime: DirectorRuntime,
  proposal: DirectorProposal,
  prompt: string,
): Promise<DirectorActionOutcome> {
  const targetSession = runtime.deps.findSession(proposal.sessionId);
  const attached = runtime.attachedSessionById.get(proposal.sessionId);
  if (!targetSession || (attached && attached !== targetSession) || normalizeProjectKey(targetSession.path) !== normalizeProjectKey(proposal.projectPath)) {
    return { ok: false, error: 'Target session no longer matches this proposal.' };
  }
  const { eligibility } = checkEligibilityFor(runtime, targetSession, true);
  if (!eligibility.eligible) return { ok: false, error: `Cannot send proposal (${eligibility.reason}).` };
  const expectedGeneration = runtime.turnGenerationBySession.get(targetSession.id) ?? 0;
  const settled = await deliverPromptAndAwaitSettlement(runtime, targetSession, prompt, expectedGeneration);
  if (!settled.ok) return { ok: false, error: `Could not deliver prompt (${settled.reason ?? 'withheld'}).` };
  recordNudge(runtime, targetSession.id, runtime.nowMs());
  return { ok: true };
}

export async function handleDecideProposal(
  runtime: DirectorRuntime,
  callbacks: DeliveryCallbacks,
  input: DirectorDecideProposalInput,
): Promise<DirectorActionOutcome> {
  if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
  await runtime.store.load();
  const config = currentConfigOf(runtime);
  const timestampMs = runtime.nowMs();
  const proposal = runtime.persisted.proposals.find((candidate) => candidate.id === input.proposalId);
  const outcome = applyProposalDecision(runtime.persisted, {
    ...input,
    learningGoal: config.learningGoal,
    currentMode: config.mode,
    nowMs: timestampMs,
    makeLessonId: runtime.makeId,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };

  if (outcome.deliverPrompt !== null && proposal) {
    const delivered = await deliverApprovedProposal(runtime, proposal, outcome.deliverPrompt);
    if (!delivered.ok) return delivered;
  }
  const finalOutcome = applyProposalDecision(runtime.persisted, {
    ...input,
    learningGoal: config.learningGoal,
    currentMode: config.mode,
    nowMs: runtime.nowMs(),
    makeLessonId: runtime.makeId,
  });
  if (!finalOutcome.ok) return { ok: false, error: finalOutcome.error };
  if (finalOutcome.deliverPrompt === null && finalOutcome.targetSessionId !== null) {
    recordCooldownOnly(runtime, finalOutcome.targetSessionId, timestampMs);
  }

  runtime.persisted = finalOutcome.nextState;
  if (finalOutcome.hasGraduatedToAutonomous) runtime.deps.updateDirectorMode?.('autonomous');
  callbacks.persistState(runtime);
  callbacks.broadcastState(runtime);
  return { ok: true };
}
