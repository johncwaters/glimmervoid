import { AGENT_LAUNCH_VERSION, SESSION_HANDOVER_VERSION, SessionHandover } from '../shared/contracts/session-handover.ts';
import { CHILD_NEWS_TURN_EVENT } from '../shared/glimmervoid-lines.ts';
import { STATES } from '../shared/states.ts';
import type { ConnectToTerminalKeeper } from './drivers/terminal-host.ts';
import { TAKEN_OVER_EVENT } from './core/state-machine.ts';
import { notifyCycleOf } from './session-notify-cycle.ts';
import type { Session } from './sessions.ts';
import type { KeeperTerminal } from './terminal-keeper/keeper-terminal.ts';

const NO_HANDOVER = '';
const HANDOVER_EVENTS = [
  'state-change', 'hook-event', 'claude-session-id', 'resume-cleared', 'prompt-kind-change', 'unseen-outcome-change',
  'agents-change', 'turn-end-held', 'wakeup-change', 'chat-outbox-change', 'resize', 'usage-limit-change', 'terminal-prompt-change',
  CHILD_NEWS_TURN_EVENT,
];

function backgroundWorkOf(session: Session): SessionHandover['backgroundWork'] {
  const { counted, declared, launchedBackgroundTasks, serviceShellIds, wakeups } = session.backgroundTracking.inspectWork();
  const declaredServiceIds = declared?.flatMap(({ id, isService }) => (id && isService ? [id] : [])) ?? [];
  const serviceIds = new Set([...serviceShellIds, ...declaredServiceIds]);
  return {
    agents: [...counted].map(([id, startedAtMs]) => ({ id, startedAtMs })),
    declaredTasks: declared?.filter(({ id, isService }) => id || !isService).map(({ id, type }) => ({ id, type })) ?? null,
    launchedTasks: [
      ...[...launchedBackgroundTasks.keys()].map((taskId) => ({ taskId, isService: false })),
      ...[...serviceIds].map((taskId) => ({ taskId, isService: true })),
    ],
    wakeups: [...wakeups].map(([key, wakeup]) => ({ key, ...wakeup })),
  };
}

function heldTurnEndOf(session: Session): SessionHandover['heldTurnEnd'] {
  const held = session.backgroundTracking.heldReady();
  if (held === null) return null;
  const { source, signal, confidence, state, ts, hadWorkAtHold } = held;
  return { source, signal, confidence, state, ts, hadWorkAtHold };
}

function openTerminalAsksOf(session: Session): SessionHandover['openTerminalAsks'] {
  const { calls, ...prompt } = session.terminalPrompt.openAsks();
  return { ...prompt, calls: [...calls] };
}

function handoverOf(session: Session): SessionHandover {
  const { cols, rows } = session.ptySize();
  return {
    version: SESSION_HANDOVER_VERSION,
    launchVersion: AGENT_LAUNCH_VERSION,
    sessionId: session.id,
    agentId: session.agentId,
    path: session.path,
    dangerouslySkipPermissions: session.dangerouslySkipPermissions,
    tokens: { agent: session._agentToken, commitSigning: session._commitSigningToken, gitCredential: session._gitCredentialToken },
    hooks: { ...session._hooks.handover(), wereSeen: session.hookSeen },
    account: { id: session._launch.accountIdInUse, sinceMs: session._launch.accountInUseSinceMs, folder: session._launch.accountFolder },
    scopeUnit: session._driver.scopeUnit,
    size: { cols, rows },
    state: session.state,
    clock: { ...session._clock },
    promptPhase: session._promptPhase,
    startupSignals: [...session._startupSignals],
    pendingPrompt: { kind: session._pendingPromptKind, toolName: session._pendingPromptToolName },
    openTerminalAsks: openTerminalAsksOf(session),
    usageLimit: session._usageLimit,
    unseenOutcome: session.unseenOutcome,
    notifyCycle: notifyCycleOf(session).record(),
    conversationId: session.resumeSessionId,
    transcriptPath: session._transcriptPath,
    chatOutbox: session.chatOutboxEntries.filter(({ state }) => state !== 'submitted'),
    backgroundWork: backgroundWorkOf(session),
    heldTurnEnd: heldTurnEndOf(session),
  };
}

function keepThroughRestarts(session: Session, connectToTerminalKeeper: ConnectToTerminalKeeper | null): void {
  session._terminal().useTerminalKeeper(connectToTerminalKeeper);
  let recordedHandover = NO_HANDOVER;
  let isRecordDue = false;
  const recordIfChanged = (): void => {
    isRecordDue = false;
    const terminal = session._terminal();
    if (!terminal.canOutliveServer()) return;
    const handover = JSON.stringify(handoverOf(session));
    if (handover === recordedHandover) return;
    recordedHandover = handover;
    terminal.recordHandover(handover);
  };
  const recordOnceSettled = (): void => {
    if (isRecordDue) return;
    isRecordDue = true;
    queueMicrotask(recordIfChanged);
  };
  for (const event of HANDOVER_EVENTS) session.on(event, recordOnceSettled);
}

function leaveAgentRunning(session: Session): void {
  const terminal = session._terminal();
  if (!terminal.canOutliveServer()) return;
  const isReplacingAgent = session._teardownPending() || session._startPending !== null;
  terminal.recordHandover(isReplacingAgent ? NO_HANDOVER : JSON.stringify(handoverOf(session)));
  if (isReplacingAgent) return;
  session._hooks.leaveInPlace();
  terminal.leaveRunning();
}

function leaveAgentsRunning(sessions: Iterable<Session>): void {
  for (const session of sessions) leaveAgentRunning(session);
}

function readHandover(recorded: string): SessionHandover | null {
  if (recorded === NO_HANDOVER) return null;
  return SessionHandover.parse(JSON.parse(recorded));
}

function canTakeOver(session: Session, handover: SessionHandover): boolean {
  const isWaitingToStart = session.state === STATES.DORMANT && session._startPending === null && !session._destroyed;
  return isWaitingToStart && !session._launch.isSandboxed && session.agentId === handover.agentId && session.path === handover.path
    && session.dangerouslySkipPermissions === handover.dangerouslySkipPermissions;
}

function restoreBackgroundWork(session: Session, { agents, declaredTasks, launchedTasks, wakeups }: SessionHandover['backgroundWork']): void {
  const tracking = session.backgroundTracking;
  if (declaredTasks !== null) tracking.applyBackgroundTasks({ background_tasks: declaredTasks });
  for (const launchedTask of launchedTasks) tracking.noteTaskLaunched(launchedTask);
  for (const { id, startedAtMs } of agents) tracking.trackSubagent({ source: 'hook', signal: 'subagent-start', payload: { agent_id: id }, ts: startedAtMs });
  for (const { key, kind, fireAt, reason, ts } of wakeups) {
    if (kind === 'cron') tracking.trackWakeup({ source: 'hook', signal: 'cron-created', payload: { tool_response: { id: key } }, ts });
    if (fireAt !== null) tracking.trackWakeup({ source: 'hook', signal: 'wakeup-scheduled', payload: { tool_input: { delaySeconds: (fireAt - ts) / 1000, reason } }, ts });
  }
}

function restoreHeldTurnEnd(session: Session, heldTurnEnd: SessionHandover['heldTurnEnd']): void {
  if (heldTurnEnd === null) return;
  session.backgroundTracking.restoreGateHeldReady({ ...heldTurnEnd, source: heldTurnEnd.source, agentWorkExpiriesAtHold: 0, shellWorkExpiriesAtHold: 0 });
}

function restoreCredentials(session: Session, { tokens, hooks, account, conversationId, transcriptPath }: SessionHandover): void {
  session._agentToken = tokens.agent;
  session._commitSigningToken = tokens.commitSigning;
  session._gitCredentialToken = tokens.gitCredential;
  session._launch.takeOverAccount(account);
  session.setResumeConversation(conversationId);
  session._transcriptPath = transcriptPath;
  session._hooks.takeOver(hooks, conversationId);
  session._hookPromptReporting = session._hooks.hasInjection() ? 'hooks' : 'none';
  session._hookActivity = hooks.wereSeen ? 'seen' : 'unseen';
  session._noteLoginPromptKindFor(session._launch.buildEnv());
}

function restoreState(session: Session, handover: SessionHandover): void {
  const from = session.state;
  session._startupSignals = new Set(handover.startupSignals);
  session._promptPhase = handover.promptPhase;
  session._pendingPromptKind = handover.pendingPrompt.kind;
  session._pendingPromptToolName = handover.pendingPrompt.toolName;
  session._applyTitleContext();
  session.state = handover.state;
  session._clock = handover.clock;
  session._titleSource.resyncWorkingLatch();
  session._setUnseenOutcome(handover.unseenOutcome);
  notifyCycleOf(session).restore(handover.notifyCycle);
  if (handover.usageLimit !== null) session._setUsageLimit(handover.usageLimit);
  session.terminalPrompt.restoreOpenAsks(handover.openTerminalAsks);
  restoreBackgroundWork(session, handover.backgroundWork);
  restoreHeldTurnEnd(session, handover.heldTurnEnd);
  session.emit('state-change', { from, to: handover.state, event: TAKEN_OVER_EVENT, detail: null });
  session._emitSessionDetail();
  session._dispatchAttention({ type: 'state', state: handover.state, leftWaiting: false });
}

function takeOver(session: Session, handover: SessionHandover, terminal: KeeperTerminal, agentDoorPort: number): void {
  restoreCredentials(session, handover);
  restoreState(session, handover);
  if (session.worktreeDir) session.worktreeLifecycle.startWatching();
  if (session.worktreeDir && session.mergeStatus === 'pending-review') session.worktreeLifecycle.scheduleCheck();
  session._recorder?.writeHeader({ agent: session.agentId, hooksInjected: session._hooks.hasInjection(), ...handover.size });
  session._terminal().takeOver(terminal, { agentDoorPort, scopeUnit: handover.scopeUnit, size: handover.size });
  if (session.state === STATES.STARTING) session._driver.armInputReadyFallback();
  session.adoptChatOutbox(handover.chatOutbox);
}

export { canTakeOver, keepThroughRestarts, leaveAgentsRunning, readHandover, takeOver };
