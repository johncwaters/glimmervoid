import crypto from 'node:crypto';
import { QUIET_ARRIVAL_EVENTS } from '../../session/core/state-machine.ts';
import { clock } from '../../shared/clock.ts';
import { DirectorPersistedState } from '../../shared/contracts/director.ts';
import type { DirectorStateSnapshot } from '../../shared/contracts/director.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { errorMessage } from '../../shared/text.ts';
import { createJsonStateStore } from '../json-file.ts';
import {
  INITIAL_DIRECTOR_STATE,
  computeLessonDelta,
  decideDirectorTurnAction,
  pruneSessionLessonMemory,
  readDirectorConfig,
  withNewProposal,
} from './core/director-core.ts';
import {
  buildDirectorEvalPrompt,
  extractTraceExcerptsForScan,
  parseDirectorEvalResult,
} from './core/director-prompts-core.ts';
import {
  canSafelyDeliverNow,
  checkEligibilityFor,
  currentConfigOf,
  deliverPromptAndAwaitSettlement,
  handleDecideProposal,
  recordNudge,
} from './director-delivery.ts';
import { runEphemeralDirectorLane } from './director-lane-runner.ts';
import { handleDeleteLesson, handleScanLessons, handleUpsertLesson } from './director-lessons-actions.ts';
import type {
  DirectorRuntime,
  DirectorSession,
  DirectorWiring,
  DirectorWiringDeps,
} from './director-types.ts';

export type {
  DirectorActionOutcome,
  DirectorDecideProposalInput,
  DirectorLessonMutationInput,
  DirectorSession,
  DirectorWiring,
  DirectorWiringDeps,
} from './director-types.ts';

function isRuntimeStopped(runtime: DirectorRuntime): boolean {
  return runtime.lifecycle === 'stopped';
}

function emptyState(): DirectorPersistedState {
  return { ...INITIAL_DIRECTOR_STATE, lessons: [], proposals: [], sessionLessonMemory: {} };
}

function parsePersistedState(raw: unknown): DirectorPersistedState | null {
  const parsed = DirectorPersistedState.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function keepSessionIdSetOf(runtime: DirectorRuntime): ReadonlySet<string> {
  const configuredIds = (runtime.deps.getConfig().projects ?? [])
    .map((project) => project.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const liveIds = runtime.deps.listSessions().map((session) => session.id);
  return new Set([...configuredIds, ...liveIds]);
}

function persistState(runtime: DirectorRuntime): void {
  const prunedMemory = pruneSessionLessonMemory(runtime.persisted.sessionLessonMemory, keepSessionIdSetOf(runtime));
  runtime.persisted = { ...runtime.persisted, sessionLessonMemory: prunedMemory };
  runtime.store.write(runtime.persisted, () => JSON.stringify(runtime.persisted, null, 2))
    .catch((error: unknown) => runtime.logger.warn(`[director] failed to persist state: ${errorMessage(error)}`));
}

function snapshotOf(runtime: DirectorRuntime): DirectorStateSnapshot {
  const config = currentConfigOf(runtime);
  const sessionNudgeCounts: Record<string, number> = {};
  for (const [sessionId, counter] of runtime.countersBySession.entries()) {
    sessionNudgeCounts[sessionId] = counter.nudgesSent;
  }
  return {
    enabled: config.enabled,
    mode: config.mode,
    scope: config.scope,
    approvalsCount: runtime.persisted.approvalsCount,
    learningGoal: config.learningGoal,
    usageThresholdPercent: config.usageThresholdPercent,
    usageGuardPaused: runtime.lastUsageGuard.paused,
    usageGuardReason: runtime.lastUsageGuard.reason,
    scanning: runtime.lifecycle === 'scanning',
    lastScanAt: runtime.persisted.lastScanAt,
    lessons: [...runtime.persisted.lessons],
    proposals: [...runtime.persisted.proposals],
    sessionNudgeCounts,
  };
}

function broadcastState(runtime: DirectorRuntime): void {
  runtime.deps.broadcastControl({ type: 'director-state', snapshot: snapshotOf(runtime) });
}

const RUNTIME_CALLBACKS = { persistState, broadcastState };

async function applyTurnEvalAction(runtime: DirectorRuntime, session: DirectorSession, rawEval: Record<string, unknown>, startGeneration: number): Promise<void> {
  if ((runtime.turnGenerationBySession.get(session.id) ?? 0) !== startGeneration) return;
  if (!canSafelyDeliverNow(session)) return;
  const { eligibility, usageGuard } = checkEligibilityFor(runtime, session);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'usage-guard') broadcastState(runtime);
    return;
  }
  const evalResult = parseDirectorEvalResult(rawEval);
  const action = decideDirectorTurnAction({ mode: currentConfigOf(runtime).mode, evalResult, usageGuard });
  if (action.kind === 'defer') {
    persistState(runtime);
    broadcastState(runtime);
    return;
  }
  const timestampMs = runtime.nowMs();
  if (action.kind === 'auto-send') {
    const settled = await deliverPromptAndAwaitSettlement(runtime, session, action.prompt, startGeneration);
    if (!settled.ok) return;
    recordNudge(runtime, session.id, runtime.nowMs());
    runtime.persisted = withNewProposal(runtime.persisted, {
      id: runtime.makeId(),
      sessionId: session.id,
      sessionName: session.name,
      projectPath: session.path,
      proposedPrompt: action.prompt,
      reason: action.reason,
      confidence: 'high',
      status: 'sent',
      createdAt: timestampMs,
      decidedAt: runtime.nowMs(),
    });
    persistState(runtime);
    broadcastState(runtime);
    return;
  }
  runtime.persisted = withNewProposal(runtime.persisted, {
    id: runtime.makeId(),
    sessionId: session.id,
    sessionName: session.name,
    projectPath: session.path,
    proposedPrompt: action.prompt,
    reason: action.reason,
    confidence: action.confidence,
    status: 'pending',
    createdAt: timestampMs,
    decidedAt: null,
  });
  persistState(runtime);
  broadcastState(runtime);
}

async function runSessionEvaluation(runtime: DirectorRuntime, session: DirectorSession, startGeneration: number): Promise<void> {
  const readTracePage = runtime.deps.readTracePage;
  const tracePage = readTracePage
    ? await readTracePage(session.id, { after: 0, endingAt: 'tail' })
    : { records: [], start: 0, next: 0, reset: false, path: '' };
  if (runtime.lifecycle === 'stopped' || !currentConfigOf(runtime).enabled) return;
  if ((runtime.turnGenerationBySession.get(session.id) ?? 0) !== startGeneration) return;
  const untrustedItems = extractTraceExcerptsForScan([{
    sessionId: session.id,
    sessionName: session.name,
    projectPath: session.path,
    records: tracePage.records,
  }]);
  if (untrustedItems.length === 0) return;

  const startMemoryEpoch = runtime.memoryResetEpochBySession.get(session.id) ?? 0;
  const previousMemory = runtime.persisted.sessionLessonMemory[session.id] ?? null;
  const lessonDelta = computeLessonDelta(runtime.persisted.lessons, session.path, previousMemory);
  const controller = new AbortController();
  runtime.evalControllersBySession.set(session.id, controller);
  try {
    const rawEval = await runEphemeralDirectorLane({
      spawnLane: runtime.deps.spawnLane,
      activeControllers: runtime.activeControllers,
      controller,
      isStopped: () => runtime.lifecycle === 'stopped',
      nowMs: runtime.nowMs,
      makeId: runtime.makeId,
      laneIdPrefix: 'director:eval',
      laneName: `Director evaluate ${session.name}`,
      untrustedItems,
      promptFor: (resultPath) => buildDirectorEvalPrompt({
        resultPath,
        sessionName: session.name,
        projectPath: session.path,
        applicableLessons: lessonDelta.applicableLessons,
        lessonsHash: lessonDelta.hash,
        changed: lessonDelta.changed,
        addedIds: lessonDelta.added.map((lesson) => lesson.id),
        updatedIds: lessonDelta.updated.map((lesson) => lesson.id),
        removedIds: lessonDelta.removedIds,
      }),
    });
    if (isRuntimeStopped(runtime) || rawEval === null) return;
    if ((runtime.memoryResetEpochBySession.get(session.id) ?? 0) === startMemoryEpoch) {
      runtime.persisted = {
        ...runtime.persisted,
        sessionLessonMemory: { ...runtime.persisted.sessionLessonMemory, [session.id]: lessonDelta.memory },
      };
    }
    await applyTurnEvalAction(runtime, session, rawEval, startGeneration);
  } finally {
    if (runtime.evalControllersBySession.get(session.id) === controller) {
      runtime.evalControllersBySession.delete(session.id);
    }
  }
}

async function evaluateStoppedSession(runtime: DirectorRuntime, session: DirectorSession, startGeneration: number): Promise<void> {
  if (runtime.lifecycle === 'stopped' || runtime.evaluatingSessions.has(session.id)) return;
  runtime.evaluatingSessions.add(session.id);
  try {
    await runtime.store.load();
    if ((runtime.turnGenerationBySession.get(session.id) ?? 0) !== startGeneration) return;
    const { eligibility } = checkEligibilityFor(runtime, session);
    if (!eligibility.eligible) {
      if (eligibility.reason === 'usage-guard') broadcastState(runtime);
      return;
    }
    await runSessionEvaluation(runtime, session, startGeneration);
  } catch (error) {
    runtime.logger.warn(`[director] evaluation failed for ${session.id}: ${errorMessage(error)}`);
  } finally {
    if ((runtime.turnGenerationBySession.get(session.id) ?? 0) === startGeneration) {
      runtime.evaluatingSessions.delete(session.id);
    }
  }
}

function retirePendingProposalsFor(runtime: DirectorRuntime, sessionId: string): boolean {
  const hasPending = runtime.persisted.proposals.some((proposal) => proposal.sessionId === sessionId && proposal.status === 'pending');
  if (!hasPending) return false;
  const timestampMs = runtime.nowMs();
  runtime.persisted = {
    ...runtime.persisted,
    proposals: runtime.persisted.proposals.map((proposal) => (
      proposal.sessionId === sessionId && proposal.status === 'pending'
        ? { ...proposal, status: 'skipped', decidedAt: timestampMs }
        : proposal
    )),
  };
  persistState(runtime);
  return true;
}

function handleOperatorInput(runtime: DirectorRuntime, sessionId: string): void {
  runtime.turnGenerationBySession.set(sessionId, (runtime.turnGenerationBySession.get(sessionId) ?? 0) + 1);
  runtime.evalControllersBySession.get(sessionId)?.abort();
  runtime.evaluatingSessions.delete(sessionId);
  const hadNudges = (runtime.countersBySession.get(sessionId)?.nudgesSent ?? 0) > 0;
  runtime.countersBySession.delete(sessionId);
  const retired = retirePendingProposalsFor(runtime, sessionId);
  if (retired || hadNudges) broadcastState(runtime);
}

function clearSessionLessonMemory(runtime: DirectorRuntime, sessionId: string): void {
  runtime.memoryResetEpochBySession.set(sessionId, (runtime.memoryResetEpochBySession.get(sessionId) ?? 0) + 1);
  if (!(sessionId in runtime.persisted.sessionLessonMemory)) return;
  const nextMemory = { ...runtime.persisted.sessionLessonMemory };
  delete nextMemory[sessionId];
  runtime.persisted = { ...runtime.persisted, sessionLessonMemory: nextMemory };
  persistState(runtime);
}

function buildRuntime(deps: DirectorWiringDeps): DirectorRuntime {
  const logger = deps.logger ?? console;
  const nowMs = deps.nowMs ?? (() => clock.nowMs());
  let runtimeRef: DirectorRuntime | null = null;
  const store = createJsonStateStore({
    name: 'director-state',
    filePath: deps.statePath,
    parse: (raw) => parsePersistedState(raw),
    adopt: (loaded) => {
      if (!runtimeRef) return;
      runtimeRef.persisted = loaded ?? emptyState();
      broadcastState(runtimeRef);
    },
    nowMs,
    warn: (message, fields) => logger.warn(`[director] ${message}: ${JSON.stringify(fields)}`),
  });
  const runtime: DirectorRuntime = {
    deps,
    nowMs,
    makeId: deps.makeId ?? (() => crypto.randomUUID()),
    logger,
    store,
    persisted: emptyState(),
    countersBySession: new Map(),
    activeControllers: new Set(),
    evalControllersBySession: new Map(),
    turnGenerationBySession: new Map(),
    memoryResetEpochBySession: new Map(),
    attachedSessionById: new Map(),
    evaluatingSessions: new Set(),
    lifecycle: 'idle',
    lastBroadcastConfigKey: JSON.stringify(readDirectorConfig(deps.getConfig().director)),
    lastUsageGuard: { paused: false, reason: null, highestUsedPercent: null },
  };
  runtimeRef = runtime;
  return runtime;
}

function attachWatchedSession(runtime: DirectorRuntime, session: DirectorSession): void {
  if (session.ephemeral || session.id.startsWith('director:')) return;
  runtime.attachedSessionById.set(session.id, session);
  session.on('operator-input', () => handleOperatorInput(runtime, session.id));
  session.on('prompt-kind-change', ({ isCompacting }: { isCompacting?: boolean }) => {
    if (isCompacting === true) clearSessionLessonMemory(runtime, session.id);
  });
  session.on('state-change', ({ to, event }: { to: SessionState; event: string }) => {
    if (to === STATES.RUNNING || to === STATES.WAITING) {
      runtime.turnGenerationBySession.set(session.id, (runtime.turnGenerationBySession.get(session.id) ?? 0) + 1);
      runtime.evalControllersBySession.get(session.id)?.abort();
      runtime.evaluatingSessions.delete(session.id);
      return;
    }
    if ((to !== STATES.IDLE && to !== STATES.COMPLETE) || QUIET_ARRIVAL_EVENTS.has(event)) return;
    if (runtime.evaluatingSessions.has(session.id)) return;
    const nextGeneration = (runtime.turnGenerationBySession.get(session.id) ?? 0) + 1;
    runtime.turnGenerationBySession.set(session.id, nextGeneration);
    evaluateStoppedSession(runtime, session, nextGeneration).catch((error: unknown) => {
      runtime.logger.warn(`[director] evaluation failed for ${session.id}: ${errorMessage(error)}`);
    });
  });
  const onEnd = () => {
    runtime.turnGenerationBySession.set(session.id, (runtime.turnGenerationBySession.get(session.id) ?? 0) + 1);
    runtime.evalControllersBySession.get(session.id)?.abort();
    runtime.evalControllersBySession.delete(session.id);
    runtime.evaluatingSessions.delete(session.id);
    runtime.countersBySession.delete(session.id);
    if (runtime.attachedSessionById.get(session.id) === session) runtime.attachedSessionById.delete(session.id);
    if (retirePendingProposalsFor(runtime, session.id)) broadcastState(runtime);
  };
  session.on('exit', onEnd);
  session.on('teardown', onEnd);
}

export function createDirectorWiring(deps: DirectorWiringDeps): DirectorWiring {
  const runtime = buildRuntime(deps);
  return {
    load: () => runtime.store.load(),
    attachSession: (session) => attachWatchedSession(runtime, session),
    getSnapshot: () => snapshotOf(runtime),
    decideProposal: (input) => handleDecideProposal(runtime, RUNTIME_CALLBACKS, input),
    scanLessons: (sessionIds) => handleScanLessons(runtime, RUNTIME_CALLBACKS, sessionIds),
    async mutateLesson(input) {
      if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
      await runtime.store.load();
      return input.action === 'delete'
        ? handleDeleteLesson(runtime, RUNTIME_CALLBACKS, input.id)
        : handleUpsertLesson(runtime, RUNTIME_CALLBACKS, input);
    },
    async resetSession(sessionId) {
      if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
      await runtime.store.load();
      runtime.countersBySession.delete(sessionId);
      clearSessionLessonMemory(runtime, sessionId);
      broadcastState(runtime);
      return { ok: true };
    },
    notifyConfigChanged: () => {
      const nextConfig = currentConfigOf(runtime);
      if (!nextConfig.enabled) {
        for (const controller of runtime.activeControllers) controller.abort();
      }
      const nextKey = JSON.stringify(nextConfig);
      if (nextKey === runtime.lastBroadcastConfigKey) return;
      runtime.lastBroadcastConfigKey = nextKey;
      broadcastState(runtime);
    },
    async stop() {
      runtime.lifecycle = 'stopped';
      for (const controller of runtime.activeControllers) controller.abort();
      runtime.activeControllers.clear();
      runtime.evalControllersBySession.clear();
      await runtime.store.idle();
    },
  };
}
