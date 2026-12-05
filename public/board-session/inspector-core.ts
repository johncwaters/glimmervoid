import type { SessionState } from '#shared/states.ts';
import { BADGE_LABELS } from '#shared/states.ts';
import type { StatusIcon } from '#shared/state-icons.ts';
import type { ActivityBeat, ChatPhase } from '../chat/chat-activity-core.ts';
import type { AgentRow, MarkKind } from './agent-marks-core.ts';

export const MENU_TEXT = 'Agent menu';
export const ACCOUNT_TEXT = 'Model and account';
export const OPEN_REPO_TEXT = 'Open a repo';
export const PICK_AGENT_TEXT = 'Pick agent';
export const SET_AGENT_TEXT = 'Set agent';
export const MESSAGE_TEXT = 'Message';
export const CLOSE_INSPECTOR_TEXT = 'Close inspector';
export const FLAG_ICON_PATH = 'M4 14V2.5h8l-2 3 2 3H4';
const RESTART_TEXT = 'Restart';
const RESTART_ORCHESTRATOR_TEXT = 'Restart Orchestrator';
const CLOSE_TEXT = 'Close';

const MAX_RECENT_PATHS = 8;
const MAX_SHOWN_MESSAGES = 6;
const SHORT_ID_LENGTH = 8;

export interface AgentRef {
  agentId: string;
  name: string;
  state: SessionState;
  icon: StatusIcon;
}

interface InspectorMessage {
  direction: 'sent' | 'received';
  peerName: string;
  at: number;
}

export interface AgentMessage {
  fromSessionId: string;
  toSessionId: string;
  at: number;
}

export interface InspectorPresence {
  workedPath: string | null;
  editedPaths: readonly string[];
  readPaths: readonly string[];
  hasWait: boolean;
}

export interface InspectorView extends AgentRef {
  kind: MarkKind;
  stateText: string;
  parent: AgentRef | null;
  children: AgentRef[];
  recentPaths: string[];
  messages: InspectorMessage[];
  hasWait: boolean;
}

interface InspectorRepo {
  repoName: string;
  repoDir: string;
}

export interface InspectorFacts {
  phase: ChatPhase;
  beat: ActivityBeat | null;
  digest: string | null;
  misfit: string | null;
  failure: string | null;
  canPickAgent: boolean;
  repos: readonly InspectorRepo[];
}

export type InspectorMenuKind = 'open-repo' | 'restart' | 'account' | 'close';

interface InspectorMenuEntry {
  kind: InspectorMenuKind;
  label: string;
  action: string;
}

export interface InspectorRefusal {
  agentId: string;
  text: string;
}

interface InspectorDisplay {
  isSession: boolean;
  isActivityHidden: boolean;
  isFlagged: boolean;
  isFailed: boolean;
  isPickAgentHidden: boolean;
  refusalText: string | null;
  repos: readonly InspectorRepo[];
  menu: InspectorMenuEntry[];
}

interface ChatCardAnswerDetail {
  cardId: string;
  action: string;
  value: string;
}

function refOf(row: AgentRow): AgentRef {
  return { agentId: row.agentId, name: row.name, state: row.state, icon: row.icon };
}

function recentPathsOf(presence: InspectorPresence | undefined): string[] {
  if (presence === undefined) return [];
  const workedPaths = presence.workedPath === null ? [] : [presence.workedPath];
  return [...new Set([...workedPaths, ...presence.editedPaths, ...presence.readPaths])].slice(0, MAX_RECENT_PATHS);
}

function messagesOf(roster: readonly AgentRow[], messages: readonly AgentMessage[], agentId: string): InspectorMessage[] {
  const nameOf = (sessionId: string) => roster.find((row) => row.agentId === sessionId)?.name ?? sessionId.slice(0, SHORT_ID_LENGTH);
  return messages
    .flatMap((message): InspectorMessage[] => {
      if (message.fromSessionId === agentId) return [{ direction: 'sent', peerName: nameOf(message.toSessionId), at: message.at }];
      if (message.toSessionId === agentId) return [{ direction: 'received', peerName: nameOf(message.fromSessionId), at: message.at }];
      return [];
    })
    .sort((first, second) => second.at - first.at)
    .slice(0, MAX_SHOWN_MESSAGES);
}

export function inspectorViewOf(roster: readonly AgentRow[], presences: ReadonlyMap<string, InspectorPresence>, messages: readonly AgentMessage[], agentId: string): InspectorView | null {
  const row = roster.find((candidate) => candidate.agentId === agentId);
  if (row === undefined) return null;
  const parentRow = row.parentId === null ? undefined : roster.find((candidate) => candidate.agentId === row.parentId);
  const presence = presences.get(agentId);
  return {
    ...refOf(row),
    kind: row.kind,
    stateText: BADGE_LABELS[row.state],
    parent: parentRow === undefined ? null : refOf(parentRow),
    children: roster.filter((candidate) => candidate.parentId === agentId).map(refOf),
    recentPaths: recentPathsOf(presence),
    messages: messagesOf(roster, messages, agentId),
    hasWait: presence?.hasWait === true,
  };
}

export function messageLineOf(message: InspectorMessage): string {
  return message.direction === 'sent' ? `To ${message.peerName}` : `From ${message.peerName}`;
}

function menuOf(kind: MarkKind): InspectorMenuEntry[] {
  if (kind === 'subagent') return [];
  const account: InspectorMenuEntry = { kind: 'account', label: ACCOUNT_TEXT, action: 'board-session-agent-account' };
  if (kind === 'branch') {
    return [
      { kind: 'restart', label: RESTART_TEXT, action: 'board-session-agent-restart' },
      account,
      { kind: 'close', label: CLOSE_TEXT, action: 'board-session-agent-close' },
    ];
  }
  return [
    { kind: 'restart', label: RESTART_ORCHESTRATOR_TEXT, action: 'board-session-agent-restart' },
    account,
    { kind: 'open-repo', label: OPEN_REPO_TEXT, action: 'board-session-open-repo' },
  ];
}

export function inspectorDisplayOf(view: InspectorView, facts: InspectorFacts, refusal: InspectorRefusal | null): InspectorDisplay {
  return {
    isSession: view.kind !== 'subagent',
    isActivityHidden: view.kind !== 'branch',
    isFlagged: facts.misfit !== null,
    isFailed: facts.failure !== null,
    refusalText: refusal !== null && refusal.agentId === view.agentId ? refusal.text : null,
    repos: view.kind === 'orchestrator' ? facts.repos : [],
    isPickAgentHidden: !facts.canPickAgent,
    menu: menuOf(view.kind),
  };
}

export function selectedAgentIdIn(roster: readonly AgentRow[], selectedAgentId: string | null): string | null {
  if (selectedAgentId === null) return null;
  return roster.some((row) => row.agentId === selectedAgentId) ? selectedAgentId : null;
}

export function branchIdOfStepBox(branches: readonly { sessionId: string; stepBoxId: string | null }[], boxId: string): string | null {
  return branches.find((branch) => branch.stepBoxId === boxId)?.sessionId ?? null;
}

export function parseChatCardAnswer(cardId: string | null, action: string | null, value: string | null): ChatCardAnswerDetail | null {
  if (cardId === null || action === null || value === null) return null;
  return { cardId, action, value };
}

export function stringDetailOf(event: Event, key: string): string | null {
  if (!(event instanceof CustomEvent) || typeof event.detail !== 'object' || event.detail === null) return null;
  const value: unknown = Reflect.get(event.detail, key);
  return typeof value === 'string' ? value : null;
}
