import { GLIMMERVOID_CYCLE_SILENT_REASON, createNotifyGate, decideAcknowledge, explainNotification, nextGlimmervoidCyclePhase } from '../../session/core/notify-gate.ts';
import type { GlimmervoidCycleEvent, GlimmervoidCyclePhase } from '../../session/core/notify-gate.ts';
import { QUIET_FINISH_EVENT } from '../../session/core/state-machine.ts';
import { validResumeSessionId } from '../../session/core/auto-resume.ts';
import { SESSION_DRIVER_EVENTS } from '../../session/drivers/driver.ts';
import type { SessionDriverEventPayloads } from '../../session/drivers/driver.ts';
import type { PlanGate } from '../../shared/contracts/plan-gate.ts';
import { isPlanGateEnabled } from '../../session/core/plan-gate-core.ts';
import type { ClaudeSessionIdEvent, Session } from '../../session/sessions.ts';
import type { LateFinish } from '../../session/core/agent-tracker.ts';
import { SHELL_AGENT_ID, type PersistedTaskTitle } from '../../shared/contracts/config.ts';
import type { SnoozeCause, UnseenOutcome, UsageLimit } from '../../shared/contracts/session.ts';
import type { InstallDetail, InstallFailureKind, SessionStatusFields } from '../../shared/contracts/control-messages.ts';
import type { SessionPrLinks } from '../../shared/contracts/my-prs.ts';
import { AGENT_ATTENTION_NOTE_SEPARATOR, ATTENTION_NOTE_NOTIFY_CATEGORY } from '../../shared/contracts/session.ts';
import type { AgentDoneLine, AttentionNote, ChatOutboxEntry, ConversationApproval } from '../../shared/contracts/session.ts';
import { decideExitClose } from '../../session/core/exit-close.ts';
import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';
import type { ControlMessageRecord } from '../core/control-replay-core.ts';
import { decideTurnWorkingFromHook, decideWasActiveFlip, decideWasWorkingFlip } from './core/session-registry-core.ts';
import type { CommandNoteOutcome } from '../../session/session-prompt-notes.ts';
import type { AgentCommand } from '../../shared/contracts/session.ts';
import { adapterBucket, classifySessionExit } from '../core/telemetry-core.ts';
import { INTERACTIVE_LANE } from '../usage/core/usage-lane-core.ts';
import type { Telemetry } from '../telemetry.ts';
import type { CommitSessions } from '../commit-sessions.ts';
import type { SessionEndCause, SessionExitKind, TelemetryEventName, TelemetryEventProperties } from '../../shared/contracts/telemetry.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import { readLastAssistantMessage } from '../core/child-channel-core.ts';
import { CHILD_NEWS_TURN_EVENT } from '../../shared/glimmervoid-lines.ts';

const IDLE_COMPACTION_CONFIRM_MS = 10000;
const COMMAND_NOTE_EVENTS = Object.freeze({ shown: 'command_hint_shown', ran: 'agent_command_used', followed: 'command_hint_followed' } as const satisfies Record<CommandNoteOutcome, TelemetryEventName>);

interface WiringProject extends Record<string, unknown> {
  id?: string;
}

interface WiringConfig {
  projects: WiringProject[];
  planGate?: unknown;
}


interface SessionEventDependencies {
  configStore: SessionPersistenceStore;
  config: WiringConfig;
  recordLane: (sessionId: string, lane: string, vendor?: string) => void;
  usage: { refreshSessions: () => void; nudgeSession: (transcriptPath?: string | null) => void };
  broadcastControl: (message: ControlMessageRecord) => void;
  telegramChannel: { noteStateChange: (id: string) => void; recheck: (id: string) => void };
  notificationManager: {
    acknowledge: (id: string) => void;
    trigger: (id: string, category: string, message: string) => void;
    noteOperatorActivity: () => void;
  };
  attachSessionPrLink: (session: Session) => void;
  closeSessionDataClients: (id: string) => void;
  removeExitedSession?: (id: string) => void;
  taskTitleRefiner?: { attachSession: (session: Session) => void; onTurnEnd: (session: Session) => void } | null;
  director?: { onTurnEnd: (session: Session, finalReply: string | null) => void } | null;
  traceWiring?: { attachSession: (session: Session) => void; drainSession: (sessionId: string) => Promise<void> } | null;
  verification?: { attachSession: (session: Session) => void } | null;
  loopGuard?: { attachSession: (session: Session) => void } | null;
  reactions?: { attachSession: (session: Session) => void } | null;
  starHint?: { attachSession: (session: Session) => void } | null;
  commitSessions?: Pick<CommitSessions, 'noteHeadChange'> | null;
  pushProvenanceNotes?: (repoDir: string) => Promise<void>;
  telemetry?: Pick<Telemetry, 'capture' | 'captureException'> | null;
  registerStatusFlusher?: (flush: () => void) => void;
  logger: Pick<Console, 'error' | 'log' | 'warn'>;
}

interface NotifyCopyContext {
  agentNote: string | null;
}

function waitingCopy(name: string, context: NotifyCopyContext): string {
  if (context.agentNote) return `${name}: ${context.agentNote}`;
  return `${name} needs your input`;
}

const NOTIFY_MESSAGES: Record<string, (name: string, context: NotifyCopyContext) => string> = {
  waiting: waitingCopy,
  complete: (name) => `${name} finished working`,
  failed: (name) => `${name} failed`,
};

interface SessionPersistenceStore {
  save: (mutator: (config: WiringConfig) => void) => unknown;
  saveAsync?: (mutator: (config: WiringConfig) => void) => Promise<unknown>;
}

function persistSessionField(
  configStore: SessionPersistenceStore,
  liveConfig: WiringConfig,
  sessionId: string,
  field: string,
  value: unknown,
): void | Promise<void> {
  const mutator = (config: WiringConfig) => {
    const project = config.projects.find((candidate) => candidate.id === sessionId);
    if (!project) return;
    if (value === undefined) {
      delete project[field];
      return;
    }
    project[field] = value;
  };
  const applySavedField = (freshConfig: unknown) => {
    if (freshConfig) mutator(liveConfig);
  };
  if (configStore.saveAsync) return configStore.saveAsync(mutator).then(applySavedField);
  applySavedField(configStore.save(mutator));
}

function createSessionEventWiring(dependencies: SessionEventDependencies): (session: Session) => void {
  const dirtyStatusFlushers = new Set<() => void>();
  dependencies.registerStatusFlusher?.(() => {
    for (const flush of [...dirtyStatusFlushers]) flush();
  });
  return function wireSessionEvents(session: Session): void {
    dependencies.traceWiring?.attachSession(session);
    const settleUnrecordedChatPromptsOnceDrained = async (endedTurnEntryIds: string[]): Promise<void> => {
      if (endedTurnEntryIds.length === 0) return;
      await dependencies.traceWiring?.drainSession(session.id).catch((error: unknown) => dependencies.logger.warn(`[session ${session.id}] trace drain at turn end failed: ${errorMessage(error)}`));
      session.settleUnrecordedChatPrompts(endedTurnEntryIds);
    };
    dependencies.verification?.attachSession(session);
    dependencies.loopGuard?.attachSession(session);
    dependencies.reactions?.attachSession(session);
    dependencies.taskTitleRefiner?.attachSession(session);
    dependencies.starHint?.attachSession(session);
    let pendingPromptKind: string | null = null;
    let pendingAgentNote: string | null = null;
    const notifyGate = createNotifyGate();
    let glimmervoidCyclePhase: GlimmervoidCyclePhase = 'operator';
    let unseenOutcomeBeforeGlimmervoidCycle: UnseenOutcome | null = null;
    const moveGlimmervoidCycle = (event: GlimmervoidCycleEvent): void => {
      glimmervoidCyclePhase = nextGlimmervoidCyclePhase(glimmervoidCyclePhase, event);
      if (glimmervoidCyclePhase === 'operator') unseenOutcomeBeforeGlimmervoidCycle = null;
    };
    const isOperatorAttended = session.attentionOwner === 'operator';
    let isAcknowledgeDeferredForCompaction = false;
    let isCompacting = false;
    let compactionConfirmTimer: NodeJS.Timeout | null = null;
    const clearCompactionConfirm = () => {
      if (compactionConfirmTimer === null) return;
      clearTimeout(compactionConfirmTimer);
      compactionConfirmTimer = null;
    };
    const releaseDeferredAcknowledge = () => {
      clearCompactionConfirm();
      if (!isAcknowledgeDeferredForCompaction) return;
      isAcknowledgeDeferredForCompaction = false;
      dependencies.notificationManager.acknowledge(session.id);
    };
    const armCompactionConfirm = () => {
      if (session._hooksReportPrompts) return;
      compactionConfirmTimer = setTimeout(() => {
        compactionConfirmTimer = null;
        if (isCompacting) return;
        releaseDeferredAcknowledge();
      }, IDLE_COMPACTION_CONFIRM_MS);
      compactionConfirmTimer.unref();
    };
    let pendingStatus: SessionStatusFields | null = null;
    const flushStatus = () => {
      dirtyStatusFlushers.delete(flushStatus);
      const fields = pendingStatus;
      pendingStatus = null;
      if (fields === null || session._destroyed) return;
      dependencies.broadcastControl({ type: 'session-status', id: session.id, session: session.name, timestamp: clock.nowMs(), ...fields });
    };
    const noteStatus = (fields: SessionStatusFields) => {
      if (pendingStatus === null) {
        dirtyStatusFlushers.add(flushStatus);
        setImmediate(flushStatus);
      }
      pendingStatus = { ...pendingStatus, ...fields };
    };
    let lastPersistedWasActive: boolean | null = null;
    let lastPersistedWasWorking: boolean | null = null;
    let isTurnWorking: boolean | null = null;
    let spawnedAtMs: number | null = null;
    let lastPersistedSnoozeCause = session.snoozeCause;
    const persistProjectField = (field: string, value: unknown) => {
      void Promise.resolve(persistSessionField(dependencies.configStore, dependencies.config, session.id, field, value))
        .catch((error: unknown) => dependencies.logger.warn(`[config] Failed to persist ${field}: ${errorMessage(error)}`));
    };
    const persistSnoozeCause = () => {
      if (session.snoozeCause === lastPersistedSnoozeCause) return;
      lastPersistedSnoozeCause = session.snoozeCause;
      persistProjectField('snoozeCause', session.snoozeCause);
    };
    const captureSessionEnded = (exitKind: SessionExitKind) => {
      if (spawnedAtMs === null) return;
      const durationSeconds = Math.max(0, Math.round((clock.nowMs() - spawnedAtMs) / 1000));
      spawnedAtMs = null;
      dependencies.telemetry?.capture('session_ended', {
        adapter: adapterBucket(session.agentId),
        exit_kind: exitKind,
        duration_seconds: durationSeconds,
      });
    };

    const persistWasWorking = () => {
      const hasBackgroundWork = session.hasBackgroundWork;
      if (isTurnWorking === null && !hasBackgroundWork) return;
      const wasWorking = isTurnWorking === true || hasBackgroundWork;
      if (wasWorking === lastPersistedWasWorking) return;
      const hasWorkStartedOrEnded = wasWorking || lastPersistedWasWorking === true;
      const hasNoLastWorkedAt = typeof dependencies.config.projects.find((project) => project.id === session.id)?.lastWorkedAt !== 'number';
      lastPersistedWasWorking = wasWorking;
      persistProjectField('wasWorking', wasWorking);
      if (hasWorkStartedOrEnded || hasNoLastWorkedAt) persistProjectField('lastWorkedAt', clock.nowMs());
    };
    const markTurnWorking = () => {
      isTurnWorking = true;
      persistWasWorking();
    };
    let turnFinalReply: string | null = null;
    session.on('hook-event', ({ event, payload }: { event: string; payload?: Record<string, unknown> }) => {
      if (event.toLowerCase() === 'stop' && payload) turnFinalReply = readLastAssistantMessage(payload);
      const nextIsTurnWorking = decideTurnWorkingFromHook(event);
      if (nextIsTurnWorking === null) return;
      isTurnWorking = nextIsTurnWorking;
      persistWasWorking();
    });

    let liveTranscriptPath: string | null = null;
    session.on('claude-session-id', ({ id, vendor, isResumeTarget, transcriptPath }: ClaudeSessionIdEvent) => {
      liveTranscriptPath = transcriptPath;
      if (isResumeTarget) persistProjectField('resumeSessionId', id);
      dependencies.recordLane(id, INTERACTIVE_LANE, vendor);
      dependencies.usage.refreshSessions();
    });
    session.on(SESSION_DRIVER_EVENTS.agentSession, ({ agentSessionId }: SessionDriverEventPayloads['driver-agent-session']) => {
      persistProjectField('driverKind', 'acp');
      if (dependencies.config.projects.find((candidate) => candidate.id === session.id)?.acpMigrationFreshFallback !== undefined) {
        persistProjectField('acpMigrationFreshFallback', undefined);
      }
      const validId = validResumeSessionId(agentSessionId);
      if (validId !== null) persistProjectField('resumeSessionId', validId);
    });
    session.on('dependency-install-failed', ({ tool, tool_major, cause }: TelemetryEventProperties<'dependency_install_failed'>) => {
      dependencies.telemetry?.capture('dependency_install_failed', { tool, tool_major, cause });
    });
    session.on('background-work-outlived-limit', ({ kind, minutesPastLimit }: LateFinish) => {
      dependencies.telemetry?.capture('background_work_outlived_limit', {
        adapter: adapterBucket(session.agentId),
        kind,
        minutes_past_limit: minutesPastLimit,
      });
    });
    session.on('resume-cleared', () => persistProjectField('resumeSessionId', null));
    session.on('task-title-state-change', (titleState: PersistedTaskTitle | undefined) => {
      if (session.ephemeral) return;
      persistProjectField('taskTitleState', titleState);
    });
    const savedTitleState = dependencies.config.projects.find((project) => project.id === session.id)?.taskTitleState;
    if (!session.ephemeral && JSON.stringify(savedTitleState) !== JSON.stringify(session.persistedTaskTitle)) {
      persistProjectField('taskTitleState', session.persistedTaskTitle);
    }
    session.on('error', (error: unknown) => {
      dependencies.logger.error(`[${session.name}] error: ${errorMessage(error)}`);
      dependencies.telemetry?.captureException(error, { handled: true });
    });
    session.on('exit', ({ exitCode, signal, reason, exitedOnItsOwn }: { exitCode: number | null; signal: unknown; reason?: string; exitedOnItsOwn?: boolean }) => {
      flushStatus();
      clearCompactionConfirm();
      const reasonText = reason ? `, reason=${reason}` : '';
      dependencies.logger.log(`[${session.name}] exited (code=${exitCode}, signal=${signal}${reasonText})`);
      captureSessionEnded(classifySessionExit({ exitCode, signal, reason }));
      closeSessionAfterExit(exitedOnItsOwn === true);
    });
    function closeSessionAfterExit(exitedOnItsOwn: boolean) {
      const project = dependencies.config.projects.find((candidate) => candidate.id === session.id);
      const exitClose = decideExitClose({
        exitedOnItsOwn,
        isConfiguredSession: project !== undefined,
        mergeStatus: session.mergeStatus,
        isWorkspace: session.isWorkspace,
      });
      if (exitClose === 'remove') {
        dependencies.logger.log(`[${session.name}] agent quit on its own, removing the session`);
        dependencies.removeExitedSession?.(session.id);
        return;
      }
      if (exitClose === 'confirm') dependencies.broadcastControl({ type: 'session-close-confirm', id: session.id, mergeStatus: session.mergeStatus });
    }
    session.on('teardown', ({ cause }: { id: string; cause: SessionEndCause }) => {
      dirtyStatusFlushers.delete(flushStatus);
      pendingStatus = null;
      clearCompactionConfirm();
      isAcknowledgeDeferredForCompaction = false;
      dependencies.telegramChannel.noteStateChange(session.id);
      captureSessionEnded(cause);
    });

    session.on('post-turn-check', () => dependencies.usage.nudgeSession(liveTranscriptPath));

    session.on('state-change', ({ from, to, event, detail }: {
      from: SessionState;
      to: SessionState;
      event: string;
      detail: { signal?: string | null; isIdleCompactionActivity?: boolean } | null;
    }) => {
      if ((to === STATES.IDLE || to === STATES.COMPLETE) && event !== QUIET_FINISH_EVENT) {
        dependencies.taskTitleRefiner?.onTurnEnd(session);
        dependencies.director?.onTurnEnd(session, turnFinalReply);
        turnFinalReply = null;
        void settleUnrecordedChatPromptsOnceDrained(session.takenChatEntryIds());
      }
      if (event === 'spawn_success') {
        spawnedAtMs = clock.nowMs();
        dependencies.telemetry?.capture('session_started', { adapter: adapterBucket(session.agentId) });
      }
      dependencies.telegramChannel.noteStateChange(session.id);
      noteStatus({
        transition: { from: pendingStatus?.transition?.from ?? from, to, event },
        stateSince: session.stateSince,
        workElapsedMs: session.workElapsedMs,
        workSince: session.workSince,
        skipPerms: session.dangerouslySkipPermissions,
        saneYolo: session.saneYolo,
        ...(session.failureReason === null ? {} : { failureReason: session.failureReason }),
        snoozeCause: session.snoozeCause,
      });
      persistSnoozeCause();

      const nextWasActive = decideWasActiveFlip(to, event, session.pendingRestart);
      if (nextWasActive !== null && nextWasActive !== lastPersistedWasActive) {
        lastPersistedWasActive = nextWasActive;
        persistProjectField('wasActive', nextWasActive);
      }
      const nextIsTurnWorking = decideWasWorkingFlip(to, event, detail?.isIdleCompactionActivity === true);
      if (nextIsTurnWorking !== null) isTurnWorking = nextIsTurnWorking;
      persistWasWorking();
      const acknowledgeDecision = decideAcknowledge(isAcknowledgeDeferredForCompaction, from, event, detail?.isIdleCompactionActivity === true);
      isAcknowledgeDeferredForCompaction = acknowledgeDecision.isAcknowledgeDeferred;
      clearCompactionConfirm();
      if (isAcknowledgeDeferredForCompaction) armCompactionConfirm();
      if (acknowledgeDecision.shouldAcknowledge) dependencies.notificationManager.acknowledge(session.id);

      if (to === STATES.INITIALIZING || to === STATES.WAITING) moveGlimmervoidCycle('cycle-cleared');
      const { category, reason } = explainNotification(
        to,
        notifyGate,
        event,
        { signal: detail?.signal ?? undefined, hookSeen: session.hookSeen, attentionOwner: session.attentionOwner, isMachineShell: session.agentId === SHELL_AGENT_ID, isGlimmervoidCycle: glimmervoidCyclePhase !== 'operator' },
      );
      if (reason === 'cycle-reset-user-driven') moveGlimmervoidCycle('cycle-start');
      const isQuietChildNewsComplete = to === STATES.COMPLETE && reason === GLIMMERVOID_CYCLE_SILENT_REASON && glimmervoidCyclePhase !== 'operator';
      const shouldSettleQuietFinish = isQuietChildNewsComplete && unseenOutcomeBeforeGlimmervoidCycle === null;
      if (isQuietChildNewsComplete) {
        moveGlimmervoidCycle('quiet-finish');
        session._setUnseenOutcome(unseenOutcomeBeforeGlimmervoidCycle);
      }
      session.recordNotifyDecision({
        ts: clock.nowMs(),
        kind: 'notify',
        to,
        event: event || null,
        signal: detail?.signal || null,
        hookSeen: session.hookSeen,
        category,
        reason,
      });
      if (shouldSettleQuietFinish) {
        session.transition(QUIET_FINISH_EVENT);
        return;
      }
      if (!category) return;
      const message = NOTIFY_MESSAGES[category];
      if (!message) return;
      const agentNoteForCopy = pendingPromptKind === 'agent' ? pendingAgentNote : null;
      dependencies.notificationManager.trigger(
        session.id,
        category,
        message(session.name, { agentNote: agentNoteForCopy }),
      );
      if (agentNoteForCopy !== null) pendingAgentNote = null;
    });

    session.on('command-note', ({ command, outcome }: { command: AgentCommand; outcome: CommandNoteOutcome }) => {
      dependencies.telemetry?.capture(COMMAND_NOTE_EVENTS[outcome], { command, adapter: adapterBucket(session.agentId) });
    });
    session.on('agent-attention', ({ note }: { note: string }) => {
      pendingAgentNote = pendingAgentNote === null ? note : `${pendingAgentNote}${AGENT_ATTENTION_NOTE_SEPARATOR}${note}`;
    });
    session.on('attention-notes', ({ notes }: { notes: AttentionNote[] }) => {
      noteStatus({ attentionNotes: notes });
      const newestNote = notes[0];
      if (!newestNote || !isOperatorAttended) return;
      dependencies.notificationManager.trigger(session.id, ATTENTION_NOTE_NOTIFY_CATEGORY, `${session.name}: ${newestNote.note}`);
    });
    session.on('user-prompt', ({ isSelfWake }: { isSelfWake: boolean }) => {
      markTurnWorking();
      pendingAgentNote = null;
      if (!isSelfWake) notifyGate.reset();
      if (!isSelfWake) moveGlimmervoidCycle('cycle-start');
      releaseDeferredAcknowledge();
    });
    session.on('waiting-input-acknowledged', () => dependencies.notificationManager.acknowledge(session.id));
    session.on('operator-input', () => {
      dependencies.notificationManager.noteOperatorActivity();
      if (glimmervoidCyclePhase === 'operator') return;
      moveGlimmervoidCycle('cycle-cleared');
      notifyGate.reset();
    });
    session.on(CHILD_NEWS_TURN_EVENT, () => {
      unseenOutcomeBeforeGlimmervoidCycle ??= session.unseenOutcome;
      moveGlimmervoidCycle('news-delivered');
    });
    session.on('prompt-kind-change', ({ pendingPromptKind: nextKind, isCompacting: isNowCompacting }: { pendingPromptKind: string | null; isCompacting: boolean }) => {
      pendingPromptKind = nextKind;
      isCompacting = isNowCompacting;
    });
    session.on('agents-change', (payload: { activeAgents: number; awaitingBackgroundTasks: boolean }) => {
      persistWasWorking();
      dependencies.telegramChannel.recheck(session.id);
      noteStatus({ activeAgents: payload.activeAgents, awaitingBackgroundTasks: payload.awaitingBackgroundTasks });
    });
    session.on('snooze-cause-change', ({ snoozeCause }: { snoozeCause: SnoozeCause | null }) => {
      persistSnoozeCause();
      noteStatus({ snoozeCause });
    });
    session.on('stopping-change', ({ isStopping }: { isStopping: boolean }) => noteStatus({ isStopping }));
    session.on('wakeup-change', persistWasWorking);
    session.on('prompt-kind-change', ({ pendingPromptKind: nextKind }: { pendingPromptKind: string | null }) => noteStatus({ pendingPromptKind: nextKind }));
    session.on('usage-limit-change', ({ usageLimit }: { usageLimit: UsageLimit | null }) => noteStatus({ usageLimit }));
    session.on('unseen-outcome-change', ({ unseenOutcome }: { unseenOutcome: UnseenOutcome | null }) => {
      noteStatus({ unseenOutcome });
      if (unseenOutcome === null) unseenOutcomeBeforeGlimmervoidCycle = null;
    });

    session.on('account-change', ({ accountId }: { accountId: string | null }) => noteStatus({ accountId }));
    session.on('plan-gate-change', ({ planGate }: { planGate: PlanGate | null }) => noteStatus({ planGate }));
    session.on('conversation-change', ({ conversationApproval }: { conversationApproval: ConversationApproval | null }) => noteStatus({ conversationApproval }));
    session.on('chat-outbox-change', ({ chatOutbox }: { chatOutbox: ChatOutboxEntry[] }) => noteStatus({ chatOutbox }));
    session.on('plan-proposed', ({ planText }: { planText: string }) => {
      if (isPlanGateEnabled(dependencies.config.planGate)) session.proposePlan(planText);
    });

    session.on('merge-status', ({ mergeStatus, reason, parked }: {
      mergeStatus: string;
      reason?: string | null;
      parked?: boolean;
    }) => {
      dependencies.broadcastControl({
        type: 'session-merge-status',
        id: session.id,
        session: session.name,
        mergeStatus,
        reason: reason || null,
        parked: !!parked,
        timestamp: clock.nowMs(),
      });
      dependencies.broadcastControl({ type: 'session-git', id: session.id, worktree: !!session.isWorktree });
    });
    session.on('task-title-change', ({ taskTitle, isCustom }: { taskTitle: string | null; isCustom: boolean }) => {
      dependencies.broadcastControl({ type: 'session-title', id: session.id, taskTitle, isCustom });
    });
    session.on('agent-done-lines-change', ({ agentDoneLines }: { agentDoneLines: readonly AgentDoneLine[] }) => {
      dependencies.broadcastControl({ type: 'session-done-lines', id: session.id, agentDoneLines: [...agentDoneLines] });
      if (!session.ephemeral) persistProjectField('agentDoneLines', agentDoneLines.length > 0 ? [...agentDoneLines] : undefined);
    });
    session.on('pr-links-change', (prLinks: SessionPrLinks) => {
      if (!session.ephemeral) persistProjectField('prLinks', prLinks);
      dependencies.broadcastControl({ type: 'session-prs', id: session.id, linkedPrs: prLinks.links });
    });
    session.on('worktree-changed', ({ sig, headSha, baseRef }: { sig: string; headSha?: string; baseRef?: string | null }) => {
      dependencies.broadcastControl({ type: 'session-changed', id: session.id, sig });
      const worktreeDir = session.worktreeDir;
      if (!headSha || !worktreeDir || !session.hasOwnWorktree) return;
      void dependencies.commitSessions?.noteHeadChange({
        sessionId: session.id,
        sessionName: session.name,
        agent: session.agentId,
        taskTitle: session.taskTitle,
        worktreeDir,
        headSha,
        baseRef: baseRef ?? null,
      });
    });
    const captureLandedCommits = async ({ repoDir, fromSha, toSha, basePushed }: { repoDir: string; fromSha: string; toSha: string; basePushed: boolean }) => {
      if (!dependencies.commitSessions) return;
      await dependencies.commitSessions.noteHeadChange({
        sessionId: session.id,
        sessionName: session.name,
        agent: session.agentId,
        taskTitle: session.taskTitle,
        worktreeDir: repoDir,
        headSha: toSha,
        baseRef: fromSha,
      });
      if (basePushed) await dependencies.pushProvenanceNotes?.(repoDir);
    };
    session.on('commits-landed', ({ repoDir, fromSha, toSha, basePushed }: { repoDir: string; fromSha: string; toSha: string; basePushed?: boolean }) => {
      void captureLandedCommits({ repoDir, fromSha, toSha, basePushed: basePushed === true });
    });
    session.on('worktree-blocked', ({ branch, notice }: { branch: string | null; notice: unknown }) => {
      dependencies.broadcastControl({
        type: 'session-worktree-blocked',
        id: session.id,
        session: session.name,
        branch,
        notice,
        timestamp: clock.nowMs(),
      });
    });
    session.on('worktree-warning', ({ branch, notice, failureKind, installDetails }: { branch: string | null; notice: string; failureKind?: InstallFailureKind; installDetails?: InstallDetail[] }) => {
      dependencies.broadcastControl({
        type: 'session-worktree-warning',
        id: session.id,
        session: session.name,
        branch,
        notice,
        ...(failureKind ? { failureKind } : {}),
        ...(installDetails ? { installDetails } : {}),
        timestamp: clock.nowMs(),
      });
    });
    session.on('worktree-ready', ({ branch, base }: { branch: string | null; base?: string | null }) => {
      if (dependencies.config.projects.some((project) => project.id === session.id && project.startSha)) persistProjectField('startSha', undefined);
      dependencies.broadcastControl({
        type: 'session-worktree-ready',
        id: session.id,
        session: session.name,
        branch,
        base,
        timestamp: clock.nowMs(),
      });
      dependencies.broadcastControl({ type: 'session-git', id: session.id, worktree: !!session.isWorktree });
    });
    session.on('git-context-change', () => {
      dependencies.broadcastControl({ type: 'session-git', id: session.id, worktree: !!session.isWorktree });
    });
    session.on('rebaseline', () => dependencies.closeSessionDataClients(session.id));
    dependencies.attachSessionPrLink(session);
  };
}

export { createSessionEventWiring, persistSessionField };
