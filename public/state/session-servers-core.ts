import type { ClientMessage, ServerMessage } from '#shared/contracts/control-messages.ts';
import { MACHINE_ROW_LIMITS } from '#shared/contracts/machines.ts';
import { isPlainSessionId } from '#shared/session-link.ts';
import { HOME_SERVER } from '../server-key-core.ts';
import type { ServerKey } from '../server-key-core.ts';

type DeclaredKeys<Message> = keyof { [Key in keyof Message as string extends Key ? never : Key]: Message[Key] };
type MessageNaming<Field extends string, Message> = Message extends { type: infer Type extends string }
  ? [Extract<DeclaredKeys<Message>, Field>] extends [never] ? never : Type
  : never;
type ReceiverByMessageType = {
  [Type in MessageNaming<'id' | 'sessionId', ClientMessage>]?: Type extends MessageNaming<'id', ClientMessage> ? 'home' | 'session-server' : 'home';
};

const RECEIVER_BY_MESSAGE_TYPE = {
  'alert-seen': 'session-server',
  'answer-terminal-prompt': 'session-server',
  'cancel-wake': 'session-server',
  'debug-state': 'session-server',
  'delete-hook': 'home',
  'director-lesson': 'home',
  'director-reset-session': 'home',
  'dismiss': 'session-server',
  'export-session-transfer': 'session-server',
  'force-restart': 'session-server',
  'get-workspace-repos': 'session-server',
  'link-session-pr': 'session-server',
  'list-conversations': 'session-server',
  'pack-session-send': 'home',
  'plan-decision': 'session-server',
  'quick-session': 'session-server',
  'radar-approve-fix': 'home',
  'radar-archive-investigation': 'home',
  'radar-dismiss-fix': 'home',
  'remove-session': 'session-server',
  'rename-session': 'session-server',
  'request-diff-file': 'session-server',
  'request-review-state': 'session-server',
  'request-session-diff': 'session-server',
  'request-session-review': 'session-server',
  'request-verification': 'session-server',
  'restart': 'session-server',
  'resume-conversation': 'session-server',
  'review-mark-viewed': 'session-server',
  'review-resolve-comment': 'session-server',
  'review-send-comment': 'session-server',
  'run-session-review': 'session-server',
  'send-session-review': 'session-server',
  'secret-decision': 'home',
  'session-display-answer': 'session-server',
  'session-display-check': 'session-server',
  'session-display-close': 'session-server',
  'session-display-pick-deliver': 'session-server',
  'session-display-reply-deliver': 'session-server',
  'session-display-reopen': 'session-server',
  'session-doc-asset-read': 'session-server',
  'session-doc-open': 'session-server',
  'session-doc-read': 'session-server',
  'session-doc-save': 'session-server',
  'session-trace': 'session-server',
  'set-session-title': 'session-server',
  'set-workspace-repos': 'session-server',
  'snooze-session': 'session-server',
  'start-session': 'session-server',
  'switch-session-account': 'session-server',
  'switch-session-model': 'session-server',
  'unlink-session-pr': 'session-server',
  'watch-session-changes': 'session-server',
  'whiteboard-connect': 'home',
  'whiteboard-detach': 'home',
  'whiteboard-disconnect': 'home',
} as const satisfies ReceiverByMessageType;

const UNASKED_MACHINE_MESSAGE = {
  'add-session-result': 'dropped',
  'conversations': 'dropped',
  'debug-state-response': 'admitted',
  'delete-hook-result': 'dropped',
  'diff-file': 'dropped',
  'error': 'admitted',
  'export-session-transfer-result': 'dropped',
  'import-session-transfer-result': 'dropped',
  'machine-removed': 'dropped',
  'radar-approve-fix-result': 'dropped',
  'radar-open-session-result': 'dropped',
  'resume-conversation-ack': 'dropped',
  'review-state': 'admitted',
  'session-action-result': 'dropped',
  'session-added': 'admitted',
  'session-changed': 'admitted',
  'session-close-confirm': 'admitted',
  'session-diff': 'admitted',
  'session-diff-error': 'admitted',
  'session-display-answer-result': 'dropped',
  'session-display-check-result': 'dropped',
  'session-display-close-result': 'dropped',
  'session-display-pick-deliver-result': 'dropped',
  'session-display-reply-deliver-result': 'dropped',
  'session-display-reopen-result': 'dropped',
  'session-displays-changed': 'admitted',
  'session-doc-asset-response': 'dropped',
  'session-doc-open-result': 'dropped',
  'session-doc-response': 'dropped',
  'session-doc-save-result': 'dropped',
  'session-docs-changed': 'admitted',
  'session-error': 'admitted',
  'session-git': 'admitted',
  'session-merge-status': 'admitted',
  'session-meter': 'dropped',
  'session-modified': 'admitted',
  'session-prs': 'admitted',
  'session-removed': 'admitted',
  'session-renamed': 'admitted',
  'session-review': 'admitted',
  'session-review-handback': 'admitted',
  'session-secret-request': 'dropped',
  'session-status': 'admitted',
  'session-trace-changed': 'admitted',
  'session-trace-response': 'admitted',
  'session-wakes': 'admitted',
  'session-worktree-blocked': 'admitted',
  'session-worktree-ready': 'admitted',
  'session-worktree-warning': 'admitted',
  'set-workspace-repos-result': 'dropped',
  'start-remote-setup-result': 'dropped',
  'switch-session-account-result': 'dropped',
  'switch-session-model-result': 'dropped',
  'verification-run': 'admitted',
  'workspace-repos': 'dropped',
} as const satisfies Record<MessageNaming<'id' | 'sessionId', ServerMessage>, 'admitted' | 'dropped'>;

const MACHINE_FULL_LISTS = ['snapshot', 'session-displays-snapshot', 'session-docs-snapshot'] as const satisfies readonly ServerMessage['type'][];
const MACHINE_ANSWERS_NAMING_NO_SESSION = ['remove-session-result', 'review-result'] as const satisfies readonly ServerMessage['type'][];
const PICKER_REQUESTS = ['add-session', 'get-agent-accounts', 'get-settings', 'import-session-transfer', 'list-agents', 'list-start-picks', 'open-issue-session', 'scan-repo-roots'] as const satisfies readonly ClientMessage['type'][];
const PICKER_ANSWERS = ['agent-accounts', 'agents-listed', 'repo-roots-scanned', 'settings', 'start-picks'] as const satisfies readonly ServerMessage['type'][];
const MACHINE_MESSAGE_TYPES: readonly string[] = [...MACHINE_FULL_LISTS, ...Object.keys(UNASKED_MACHINE_MESSAGE), ...MACHINE_ANSWERS_NAMING_NO_SESSION, ...PICKER_ANSWERS];
const TYPES_SENT_TO_MACHINE: readonly string[] = [...Object.entries(RECEIVER_BY_MESSAGE_TYPE).flatMap(([type, receiver]) => (receiver === 'session-server' ? [type] : [])), ...PICKER_REQUESTS];

function sessionIdNamedBy(message: Record<string, unknown>): string | null {
  const receiver = (RECEIVER_BY_MESSAGE_TYPE as Record<string, 'home' | 'session-server' | undefined>)[String(message.type)];
  if (receiver !== 'session-server') return null;
  return typeof message.id === 'string' ? message.id : null;
}

function ownFieldOf(message: object, field: 'id' | 'sessionId'): string | null {
  const value = (message as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : null;
}

type SessionHolders = ReturnType<typeof createSessionHolders>;
type MachineListing = ReturnType<typeof createMachineListing>;
type MachineClaims = ReturnType<typeof createMachineClaims>;

function createSessionHolders() {
  const homeSessionIds = new Set<string>();
  const holderBySessionId = new Map<string, string>();

  function holderOf(sessionId: string): ServerKey | null {
    if (homeSessionIds.has(sessionId)) return HOME_SERVER;
    return holderBySessionId.get(sessionId) ?? null;
  }

  function heldBy(machineId: string): string[] {
    return [...holderBySessionId].flatMap(([sessionId, holder]) => (holder === machineId ? [sessionId] : []));
  }

  function takeForHome(sessionIds: readonly string[]): string[] {
    const displacedIds = sessionIds.filter((sessionId) => holderBySessionId.delete(sessionId));
    for (const sessionId of sessionIds) homeSessionIds.add(sessionId);
    return displacedIds;
  }

  function noteHomeMessage(message: ServerMessage): string[] {
    if (message.type === 'snapshot') {
      homeSessionIds.clear();
      return takeForHome(message.sessions.map((row) => row.id));
    }
    if (message.type === 'session-removed') {
      homeSessionIds.delete(message.id);
      return [];
    }
    const namesARow = message.type === 'session-added' || message.type === 'session-modified' || (message.type === 'session-status' && message.transition !== undefined);
    return namesARow ? takeForHome([message.id]) : [];
  }

  function release(machineId: string): void {
    for (const sessionId of heldBy(machineId)) holderBySessionId.delete(sessionId);
  }

  return {
    heldBy,
    hold: (machineId: string, sessionId: string) => { holderBySessionId.set(sessionId, machineId); },
    holderOf,
    letGo: (sessionId: string) => { holderBySessionId.delete(sessionId); },
    noteHomeMessage,
    release,
  };
}

function createMachineListing() {
  const listedMachineBySessionId = new Map<string, string>();

  function listMachineSessions(rowsByMachine: readonly { machineId: string; sessionIds: readonly string[] }[]): void {
    const previousMachineBySessionId = new Map(listedMachineBySessionId);
    listedMachineBySessionId.clear();
    for (const { machineId, sessionIds } of rowsByMachine) {
      for (const sessionId of sessionIds) {
        if (previousMachineBySessionId.get(sessionId) === machineId) listedMachineBySessionId.set(sessionId, machineId);
      }
    }
    for (const { machineId, sessionIds } of rowsByMachine) {
      for (const sessionId of sessionIds) {
        if (!listedMachineBySessionId.has(sessionId)) listedMachineBySessionId.set(sessionId, machineId);
      }
    }
  }

  return { listMachineSessions, machineListing: (sessionId: string) => listedMachineBySessionId.get(sessionId) };
}

function createMachineClaims({ heldBy, hold, holderOf, release }: SessionHolders, { machineListing }: MachineListing) {
  function canHold(machineId: string, sessionId: string): boolean {
    if (!isPlainSessionId(sessionId)) return false;
    const holder = holderOf(sessionId);
    if (holder !== null) return holder === machineId;
    const listedMachine = machineListing(sessionId);
    return listedMachine === undefined || listedMachine === machineId;
  }

  function claim(machineId: string, sessionId: string): boolean {
    if (!canHold(machineId, sessionId)) return false;
    if (holderOf(sessionId) !== null) return true;
    if (heldBy(machineId).length >= MACHINE_ROW_LIMITS.sessions) return false;
    hold(machineId, sessionId);
    return true;
  }

  function admitFullList(machineId: string, message: Extract<ServerMessage, { type: 'snapshot' }>): ServerMessage {
    const rowById = new Map(message.sessions.flatMap((row) => (canHold(machineId, row.id) ? [[row.id, row] as const] : [])));
    const isListed = (sessionId: string) => machineListing(sessionId) === machineId;
    const keptIds = new Set([...rowById.keys()].sort((firstId, secondId) => Number(isListed(secondId)) - Number(isListed(firstId))).slice(0, MACHINE_ROW_LIMITS.sessions));
    release(machineId);
    for (const sessionId of keptIds) hold(machineId, sessionId);
    return { ...message, sessions: [...rowById.values()].filter((row) => keptIds.has(row.id)) };
  }

  return { admitFullList, claim };
}

function createMachineAdmission({ holderOf, letGo }: SessionHolders, { admitFullList, claim }: MachineClaims) {
  function heldEntriesOf<Entry>(machineId: string, entryBySessionId: Record<string, Entry>): Record<string, Entry> {
    return Object.fromEntries(Object.entries(entryBySessionId).filter(([sessionId]) => holderOf(sessionId) === machineId));
  }

  function admitMachineMessage(machineId: string, message: ServerMessage): ServerMessage | null {
    if (message.type === 'snapshot') return admitFullList(machineId, message);
    if (message.type === 'session-displays-snapshot') return { ...message, sessions: heldEntriesOf(machineId, message.sessions) };
    if (message.type === 'session-docs-snapshot') return { ...message, sessions: heldEntriesOf(machineId, message.sessions) };
    if (message.type === 'session-added') return claim(machineId, message.id) ? message : null;
    if ((UNASKED_MACHINE_MESSAGE as Record<string, string | undefined>)[message.type] !== 'admitted') return null;
    const sessionId = ownFieldOf(message, 'id');
    if (sessionId === null || holderOf(sessionId) !== machineId) return null;
    if (message.type === 'session-removed') letGo(sessionId);
    return message;
  }

  function mayAnswer(machineId: string, reply: ServerMessage, askedId: unknown): boolean {
    if (!MACHINE_MESSAGE_TYPES.includes(reply.type)) return false;
    const answeredId = ownFieldOf(reply, 'id');
    if (answeredId !== null && answeredId !== askedId && holderOf(answeredId) !== machineId) return false;
    const startedId = ownFieldOf(reply, 'sessionId');
    return startedId === null || claim(machineId, startedId);
  }

  return { admitMachineMessage, mayAnswer };
}

function createSessionServers() {
  const holders = createSessionHolders();
  const listing = createMachineListing();
  const { holderOf, heldBy, noteHomeMessage, release } = holders;

  return {
    ...createMachineAdmission(holders, createMachineClaims(holders, listing)),
    heldBy,
    isHeldByAnother: (server: ServerKey, sessionId: string) => (holderOf(sessionId) ?? server) !== server,
    listMachineSessions: listing.listMachineSessions,
    noteHomeMessage,
    release,
    serverOf: (sessionId: string): ServerKey => holderOf(sessionId) ?? listing.machineListing(sessionId) ?? HOME_SERVER,
  };
}

export { createSessionServers, MACHINE_MESSAGE_TYPES, RECEIVER_BY_MESSAGE_TYPE, sessionIdNamedBy, TYPES_SENT_TO_MACHINE };
