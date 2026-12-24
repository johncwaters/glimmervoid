import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { AttentionOwner, ParentLink, SessionSnapshot, SessionState, SnoozeCause, UnseenOutcome, UsageLimit } from '#shared/contracts/session.ts';
import type { TerminalPrompt } from '#shared/contracts/terminal-prompt.ts';
import { STATES } from '#shared/states.ts';
import { HOME_SERVER } from '../server-key-core.ts';
import type { CollectionHelpers } from './define-collection.ts';
import { rowsAfterFullList } from './full-list-core.ts';

interface SessionRecord {
  id: string;
  name: string;
  state: SessionState;
  stateSince: number;
  path: string;
  agent: string;
  hasTerminal: boolean;
  dangerouslySkipPermissions: boolean;
  saneYolo: boolean;
  accountId: string | null;
  isWorktree: boolean;
  workspace: boolean;
  ephemeral: boolean;
  taskTitle: string | null;
  taskTitleIsCustom: boolean;
  parent: ParentLink | null;
  attentionOwner: AttentionOwner;
  mergeStatus: string;
  mergeReason: string | null;
  activeAgents: number;
  awaitingBackgroundTasks: boolean;
  isStopping: boolean;
  pendingPromptKind: string | null;
  terminalPrompt: TerminalPrompt | null;
  usageLimit: UsageLimit | null;
  unseenOutcome: UnseenOutcome | null;
  failureReason: string | null;
  snoozeCause: SnoozeCause | null;
}

export interface SessionsCollectionState {
  byId: Record<string, SessionRecord>;
  order: string[];
  serverBuild: string | null;
  pendingLaunches: string[];
  pendingRequests: string[];
}

export const INITIAL_SESSIONS_STATE: SessionsCollectionState = {
  byId: {},
  order: [],
  serverBuild: null,
  pendingLaunches: [],
  pendingRequests: [],
};

function sessionRecordFromSnapshot(row: SessionSnapshot): SessionRecord {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    stateSince: row.stateSince,
    path: row.path,
    agent: row.agent,
    hasTerminal: row.hasTerminal !== false,
    dangerouslySkipPermissions: row.dangerouslySkipPermissions,
    saneYolo: Boolean(row.saneYolo),
    accountId: row.accountId ?? null,
    isWorktree: row.isWorktree,
    workspace: row.isWorkspace === true,
    ephemeral: row.ephemeral === true,
    taskTitle: row.taskTitle ?? null,
    taskTitleIsCustom: row.taskTitleIsCustom === true,
    parent: row.parent ?? null,
    attentionOwner: row.attentionOwner ?? 'operator',
    mergeStatus: row.mergeStatus ?? 'none',
    mergeReason: row.mergeReason ?? null,
    activeAgents: row.activeAgents ?? 0,
    awaitingBackgroundTasks: row.awaitingBackgroundTasks === true,
    isStopping: row.isStopping === true,
    pendingPromptKind: row.pendingPromptKind ?? null,
    terminalPrompt: row.terminalPrompt ?? null,
    usageLimit: row.usageLimit ?? null,
    unseenOutcome: row.unseenOutcome ?? null,
    failureReason: row.failureReason ?? null,
    snoozeCause: row.snoozeCause ?? null,
  };
}

function sessionRecordFromCardFields(
  msg: ServerMessageOf<'session-added'> | ServerMessageOf<'session-modified'>,
  previous: SessionRecord | undefined,
): SessionRecord {
  return {
    id: msg.id,
    name: msg.session,
    state: msg.state,
    stateSince: msg.stateSince,
    path: msg.path,
    agent: msg.agent,
    hasTerminal: msg.hasTerminal !== false,
    dangerouslySkipPermissions: msg.skipPerms,
    saneYolo: msg.saneYolo,
    accountId: msg.accountId ?? null,
    isWorktree: msg.worktree,
    workspace: msg.workspace === true,
    ephemeral: msg.ephemeral === true,
    taskTitle: msg.taskTitle ?? previous?.taskTitle ?? null,
    taskTitleIsCustom: msg.taskTitleIsCustom ?? previous?.taskTitleIsCustom ?? false,
    parent: msg.parent ?? previous?.parent ?? null,
    attentionOwner: msg.attentionOwner ?? previous?.attentionOwner ?? 'operator',
    mergeStatus: previous?.mergeStatus ?? 'none',
    mergeReason: previous?.mergeReason ?? null,
    activeAgents: previous?.activeAgents ?? 0,
    awaitingBackgroundTasks: previous?.awaitingBackgroundTasks ?? false,
    isStopping: false,
    pendingPromptKind: previous?.pendingPromptKind ?? null,
    terminalPrompt: previous?.terminalPrompt ?? null,
    usageLimit: previous?.usageLimit ?? null,
    unseenOutcome: previous?.unseenOutcome ?? null,
    failureReason: msg.failureReason ?? null,
    snoozeCause: previous?.snoozeCause ?? null,
  };
}

function ensureInOrder(order: string[], sessionId: string): void {
  if (!order.includes(sessionId)) order.push(sessionId);
}

function removeFromOrder(order: string[], sessionId: string): void {
  const index = order.indexOf(sessionId);
  if (index !== -1) order.splice(index, 1);
}

function applySessionStatusToDraft(draft: SessionsCollectionState, msg: ServerMessageOf<'session-status'>): void {
  const existing = draft.byId[msg.id];
  if (!existing) {
    if (!msg.transition) return;
    draft.byId[msg.id] = {
      id: msg.id,
      name: msg.session,
      state: msg.transition.to,
      stateSince: msg.stateSince ?? msg.timestamp,
      path: '',
      agent: '',
      hasTerminal: true,
      dangerouslySkipPermissions: msg.skipPerms === true,
      saneYolo: msg.saneYolo === true,
      accountId: msg.accountId ?? null,
      isWorktree: false,
      workspace: false,
      ephemeral: false,
      taskTitle: null,
      taskTitleIsCustom: false,
      parent: null,
      attentionOwner: 'operator',
      mergeStatus: 'none',
      mergeReason: null,
      activeAgents: msg.activeAgents ?? 0,
      awaitingBackgroundTasks: msg.awaitingBackgroundTasks === true,
      isStopping: msg.isStopping === true,
      pendingPromptKind: msg.pendingPromptKind ?? null,
      terminalPrompt: msg.terminalPrompt ?? null,
      usageLimit: msg.usageLimit ?? null,
      unseenOutcome: msg.unseenOutcome ?? null,
      failureReason: msg.failureReason ?? null,
      snoozeCause: msg.snoozeCause ?? null,
    };
    ensureInOrder(draft.order, msg.id);
    return;
  }

  if (msg.transition) {
    existing.state = msg.transition.to;
    existing.stateSince = msg.stateSince ?? msg.timestamp;
    if (msg.failureReason !== undefined) existing.failureReason = msg.failureReason;
    if (msg.failureReason === undefined && msg.transition.to === STATES.INITIALIZING) existing.failureReason = null;
  }
  if (msg.saneYolo !== undefined) existing.saneYolo = msg.saneYolo;
  if (msg.snoozeCause !== undefined) existing.snoozeCause = msg.snoozeCause;
  if (msg.activeAgents !== undefined) existing.activeAgents = Math.max(0, msg.activeAgents);
  if (msg.awaitingBackgroundTasks !== undefined) existing.awaitingBackgroundTasks = msg.awaitingBackgroundTasks;
  if (msg.isStopping !== undefined) existing.isStopping = msg.isStopping;
  if (msg.unseenOutcome !== undefined) existing.unseenOutcome = msg.unseenOutcome;
  if (msg.pendingPromptKind !== undefined) existing.pendingPromptKind = msg.pendingPromptKind;
  if (msg.terminalPrompt !== undefined) existing.terminalPrompt = msg.terminalPrompt;
  if (msg.usageLimit !== undefined) existing.usageLimit = msg.usageLimit;
  if (msg.accountId !== undefined) existing.accountId = msg.accountId;
}

export interface SessionsApplyContext {
  confirmedApprovalSessionId?: string;
}

function applySnapshot(draft: SessionsCollectionState, message: Extract<ServerMessage, { type: 'snapshot' }>, helpers: CollectionHelpers<SessionsCollectionState>): void {
  const nextById: Record<string, SessionRecord> = {};
  const nextOrder: string[] = [];
  for (const row of message.sessions) {
    nextById[row.id] = sessionRecordFromSnapshot(row);
    nextOrder.push(row.id);
  }
  const byId = rowsAfterFullList(draft.byId, nextById, helpers.origin);
  const isFromHome = helpers.origin.server === HOME_SERVER;
  const keptOrder = draft.order.filter((sessionId) => byId[sessionId] !== undefined && nextById[sessionId] === undefined);
  helpers.replace({
    byId,
    order: isFromHome ? [...nextOrder, ...keptOrder] : [...keptOrder, ...nextOrder],
    serverBuild: isFromHome ? message.serverBuild ?? null : draft.serverBuild,
    pendingLaunches: isFromHome ? [] : draft.pendingLaunches,
    pendingRequests: isFromHome ? [] : draft.pendingRequests,
  });
}

export function applySessionsServerMessage(
  draft: SessionsCollectionState,
  message: ServerMessage,
  helpers: CollectionHelpers<SessionsCollectionState>,
  context: SessionsApplyContext = {},
): void {
  if (message.type === 'session-action-result') {
    if (message.ok && context.confirmedApprovalSessionId) {
      applyOptimisticApprovalDecision(draft, context.confirmedApprovalSessionId);
    }
    return;
  }
  if (message.type === 'snapshot') {
    applySnapshot(draft, message, helpers);
    return;
  }
  if (message.type === 'session-added' || message.type === 'session-modified') {
    draft.byId[message.id] = sessionRecordFromCardFields(message, draft.byId[message.id]);
    ensureInOrder(draft.order, message.id);
    return;
  }
  if (message.type === 'session-removed') {
    delete draft.byId[message.id];
    removeFromOrder(draft.order, message.id);
    return;
  }
  if (message.type === 'session-renamed') {
    const record = draft.byId[message.id];
    if (record) record.name = message.newName;
    return;
  }
  if (message.type === 'session-status') {
    applySessionStatusToDraft(draft, message);
    return;
  }
  if (message.type === 'session-title') {
    const record = draft.byId[message.id];
    if (!record) return;
    record.taskTitle = message.taskTitle;
    record.taskTitleIsCustom = message.isCustom;
    return;
  }
  if (message.type === 'session-git') {
    const record = draft.byId[message.id];
    if (record) record.isWorktree = Boolean(message.worktree);
    return;
  }
  if (message.type === 'session-merge-status') {
    const record = draft.byId[message.id];
    if (!record) return;
    record.mergeStatus = message.mergeStatus || 'none';
    record.mergeReason = message.reason ?? null;
  }
}

export function applyOptimisticSessionRename(
  draft: SessionsCollectionState,
  sessionId: string,
  newName: string,
): void {
  const record = draft.byId[sessionId];
  if (record) record.name = newName;
}

export function applyOptimisticSessionRemove(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  delete draft.byId[sessionId];
  removeFromOrder(draft.order, sessionId);
}

export function applyOptimisticSessionRestart(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  const record = draft.byId[sessionId];
  if (!record) return;
  record.state = STATES.INITIALIZING;
  record.failureReason = null;
  record.unseenOutcome = null;
  record.pendingPromptKind = null;
}

export function applyOptimisticPromptAnswer(draft: SessionsCollectionState, sessionId: string, promptId: string): void {
  const record = draft.byId[sessionId];
  if (record?.terminalPrompt?.promptId === promptId) record.terminalPrompt = null;
}

export function applyOptimisticApprovalDecision(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  const record = draft.byId[sessionId];
  if (!record) return;
  record.state = STATES.RUNNING;
  record.pendingPromptKind = null;
}

export function applyOptimisticPendingLaunch(
  draft: SessionsCollectionState,
  launchKey: string,
): void {
  if (!draft.pendingLaunches.includes(launchKey)) draft.pendingLaunches.push(launchKey);
}

export function applyOptimisticSessionStart(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  const record = draft.byId[sessionId];
  if (record?.state !== STATES.DORMANT) return;
  record.state = STATES.INITIALIZING;
  record.failureReason = null;
  record.snoozeCause = null;
}

export function applyOptimisticSessionDismiss(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  const record = draft.byId[sessionId];
  if (record) record.unseenOutcome = null;
}

export function applyOptimisticSessionSnooze(
  draft: SessionsCollectionState,
  sessionId: string,
): void {
  const record = draft.byId[sessionId];
  if (!record) return;
  record.state = STATES.DORMANT;
  record.snoozeCause = 'operator';
}

export function applyOptimisticTaskTitle(
  draft: SessionsCollectionState,
  sessionId: string,
  title: string,
): void {
  const record = draft.byId[sessionId];
  if (!record) return;
  record.taskTitle = title || null;
  record.taskTitleIsCustom = title.length > 0;
}

export function sessionPendingRequestKey(type: string, sessionId: string, detail = ''): string {
  return detail ? `${type}:${sessionId}:${detail}` : `${type}:${sessionId}`;
}

export function applyOptimisticPendingRequest(
  draft: SessionsCollectionState,
  requestKey: string,
): void {
  if (!draft.pendingRequests.includes(requestKey)) draft.pendingRequests.push(requestKey);
}

export function applyOptimisticSessionAccount(
  draft: SessionsCollectionState,
  sessionId: string,
  accountId: string | null,
): void {
  const record = draft.byId[sessionId];
  if (record) record.accountId = accountId;
}
