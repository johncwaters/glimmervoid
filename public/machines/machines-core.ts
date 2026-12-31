import type { LinkedMachineState } from '#shared/contracts/agent-machines.ts';
import type { LinkedMachine, MachineReasonCode, SessionSummary } from '#shared/contracts/machines.ts';
import type { AttentionOwner, UnseenOutcome } from '#shared/contracts/session.ts';
import { remoteRowIdOf } from '#shared/session-link.ts';
import { STATES } from '#shared/states.ts';
import type { RemoteStart, RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import type { RemotePlace } from '../focus-view/roster-groups-core.ts';
import type { LinkedMachineSessions } from '../state/collections/machines.ts';

export interface MachineMarkModel {
  name: string;
  state: LinkedMachineState;
  stateText: string | null;
  canWake: boolean;
  canOpenFrame: boolean;
}

export interface WakeableMachine {
  id: string;
  name: string;
  state: LinkedMachineState;
  reasonText: string | null;
}

export interface WakeAsk {
  problem: string | null;
}

interface MachineUpdateStatusView {
  tone: 'busy' | 'ok' | 'error' | null;
  text: string;
}

export interface MachineLineModel extends MachineMarkModel {
  id: string;
  reasonText: string | null;
  canUpdate: boolean;
  canRestartSelf: boolean;
  updateStatus: MachineUpdateStatusView | null;
  partialText: string | null;
}

export interface MachinesGroupModel {
  header: RosterGroupHeaderModel;
  lines: MachineLineModel[];
}

export interface RemoteRosterRow {
  id: string;
  name: string;
  machineId: string;
  isDormant: boolean;
  ownerId: string | null;
  state: string;
  unseenOutcome: UnseenOutcome | null;
  attentionOwner: AttentionOwner;
  place: RemotePlace;
  session: SessionSummary;
  mark: MachineMarkModel;
}

export interface RemoteRowView {
  variant: 'remote';
  key: string;
  session: SessionSummary;
  mark: MachineMarkModel;
  isOwned: boolean;
  isViewed: boolean;
}

const MACHINES_GROUP_KEY = 'linked-machines';

const PARTIAL_TEXT = 'Only some of its sessions are shown.';
const NOT_COUNTED_STATE = '';

const STATE_TEXT: Readonly<Record<LinkedMachineState, string | null>> = {
  connected: null,
  waking: 'Waking',
  asleep: 'Asleep',
  reconnecting: 'Reconnecting',
  unreachable: 'Unreachable',
  'needs-update': 'Needs update',
};

const REASON_TEXT: Readonly<Record<MachineReasonCode, string>> = {
  'pairing-lost': 'Its pairing is gone. Remove this machine and link it again.',
  'not-owner': 'It only answers its owner. Sign this machine in to Tailscale as that owner, or clear remote.ownerLogin there.',
  'host-not-allowed': 'It does not know the host name used to reach it. Set remote.publicHost there, then restart it.',
  'credentials-unreadable': 'The saved pairings on this machine cannot be read. The Glimmervoid log here says how to fix them.',
  'not-understood': 'The two machines do not understand each other. Update Glimmervoid on both.',
  'update-that-machine': 'Update Glimmervoid on that machine.',
  'update-this-machine': 'Update Glimmervoid on this machine.',
  'wake-failed': 'It did not wake.',
  'sleep-failed': 'It was not put to sleep.',
};
const WAKING_TEXT = 'Turning it on.';

const byText = (left: string, right: string) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });

export function isLastKnown(mark: MachineMarkModel): boolean {
  return mark.state !== 'connected';
}

export function isRowPressable(mark: MachineMarkModel): boolean {
  return mark.canOpenFrame && (!isLastKnown(mark) || mark.canWake);
}

export function stateNoteOf(machine: LinkedMachine): string {
  if (machine.reason?.code === 'sleep-failed') return 'connected, did not sleep';
  return (STATE_TEXT[machine.state] ?? 'Connected').toLowerCase();
}

function markOf(machine: LinkedMachine): MachineMarkModel {
  return { name: machine.name, state: machine.state, stateText: STATE_TEXT[machine.state], canWake: machine.canWake, canOpenFrame: machine.canOpenFrame !== false };
}

export function reasonTextOf({ reason }: LinkedMachine): string | null {
  if (reason?.code === 'wake-failed' && reason.detail) return wakeFailureText(reason.detail);
  if (reason?.code === 'sleep-failed' && reason.detail) return `It was not put to sleep: ${reason.detail}.`;
  return reason === null ? null : REASON_TEXT[reason.code];
}

function wakeFailureText(problem: string): string {
  return `It did not wake: ${problem}.`;
}

export function wakeStatusOf({ state, reasonText }: WakeableMachine, ask: WakeAsk | null): { tone: 'busy' | 'error'; text: string } | null {
  if (state === 'waking' || ask?.problem === null) return { tone: 'busy', text: WAKING_TEXT };
  if (reasonText !== null) return { tone: 'error', text: reasonText };
  return ask ? { tone: 'error', text: wakeFailureText(ask.problem) } : null;
}

type MachineUpdateNoticeView = NonNullable<LinkedMachine['updateNotice']>;
type NoticeState = MachineUpdateNoticeView['state'];

const UPDATE_STATE_TEXT: Readonly<Record<NoticeState, string | null>> = {
  idle: null,
  syncing: 'Updating',
  restarting: 'Restarting',
  'waiting-for-idle': 'Update ready',
  failed: 'Update failed',
};

const UPDATE_STATUS_TONE: Readonly<Record<NoticeState, MachineUpdateStatusView['tone']>> = {
  idle: null,
  syncing: 'busy',
  restarting: 'busy',
  'waiting-for-idle': null,
  failed: 'error',
};

const UPDATE_REASON_CODES: ReadonlySet<MachineReasonCode> = new Set(['update-that-machine', 'update-this-machine']);
const BUSY_UPDATE_STATES: ReadonlySet<NoticeState> = new Set(['syncing', 'restarting']);

function defaultUpdateStatusText(state: NoticeState, isSelf: boolean, machineName: string): string {
  switch (state) {
    case 'syncing': return isSelf ? 'Checking for a newer Glimmervoid release.' : `Updating ${machineName} automatically. Live sessions stay open.`;
    case 'restarting': return isSelf ? 'Restarting this machine onto the new build.' : `Restarting ${machineName} onto the new build.`;
    case 'waiting-for-idle': return isSelf ? 'Update is ready on this machine. Restarts once sessions outside terminal keeper end.' : `Update is ready on ${machineName}. Restarts once sessions outside terminal keeper end.`;
    case 'failed': return isSelf ? 'Automatic update did not complete. Update Glimmervoid on this machine.' : `Automatic update did not complete. Update Glimmervoid on ${machineName}.`;
    case 'idle': return isSelf ? 'This machine runs an older link protocol. Live sessions stay open.' : `${machineName} runs an older link protocol. Live sessions stay open.`;
  }
}

function activeUpdateNoticeOf(machine: LinkedMachine): MachineUpdateNoticeView | null {
  const notice = machine.updateNotice ?? null;
  if (notice === null) return null;
  if (machine.state === 'connected') return notice;
  if (machine.state === 'needs-update') return notice.state === 'idle' ? null : notice;
  if (machine.state === 'reconnecting' && notice.direction === 'update-that-machine' && notice.state === 'restarting') return notice;
  return null;
}

function updateStatusOf(machine: LinkedMachine, notice: MachineUpdateNoticeView | null): MachineUpdateStatusView | null {
  if (notice === null) return null;
  const isSelf = notice.direction === 'update-this-machine';
  const detail = notice.detail?.trim();
  return {
    tone: UPDATE_STATUS_TONE[notice.state],
    text: detail ? detail : defaultUpdateStatusText(notice.state, isSelf, machine.name),
  };
}

function lineStateTextOf(machine: LinkedMachine, notice: MachineUpdateNoticeView | null): string | null {
  if (machine.state !== 'connected') return STATE_TEXT[machine.state];
  return notice === null ? null : UPDATE_STATE_TEXT[notice.state];
}

function canUpdateMachine(machine: LinkedMachine, notice: MachineUpdateNoticeView | null): boolean {
  if (machine.canOpenFrame === false) return false;
  if (notice !== null && BUSY_UPDATE_STATES.has(notice.state)) return false;
  if (machine.reason?.code === 'update-that-machine') return true;
  return machine.state === 'connected' && notice?.direction === 'update-that-machine';
}

function visibleReasonText(machine: LinkedMachine, updateStatus: MachineUpdateStatusView | null): string | null {
  if (updateStatus !== null && machine.reason !== null && UPDATE_REASON_CODES.has(machine.reason.code)) return null;
  return reasonTextOf(machine);
}

function lineOf(machine: LinkedMachine): MachineLineModel {
  const notice = activeUpdateNoticeOf(machine);
  const updateStatus = updateStatusOf(machine, notice);
  return {
    ...markOf(machine),
    stateText: lineStateTextOf(machine, notice),
    id: machine.id,
    reasonText: visibleReasonText(machine, updateStatus),
    canUpdate: canUpdateMachine(machine, notice),
    canRestartSelf: notice?.direction === 'update-this-machine' && notice.state === 'waiting-for-idle',
    updateStatus,
    partialText: machine.isPartial ? PARTIAL_TEXT : null,
  };
}

function attentionOwnerOf(session: SessionSummary): AttentionOwner {
  const isParentOwned = session.state === STATES.WAITING ? !session.needsOperator : session.parentSessionId !== null;
  return isParentOwned ? 'parent' : 'operator';
}

function rosterRowOf(machine: LinkedMachine, session: SessionSummary): RemoteRosterRow {
  const mark = markOf(machine);
  return {
    id: remoteRowIdOf(machine.id, session.id),
    name: session.name,
    machineId: machine.id,
    isDormant: session.state === STATES.DORMANT,
    ownerId: session.parentSessionId,
    state: isLastKnown(mark) ? NOT_COUNTED_STATE : session.state,
    unseenOutcome: isLastKnown(mark) ? null : session.unseenOutcome,
    attentionOwner: attentionOwnerOf(session),
    place: { repositoryKey: session.repositoryKey, machineProjectKey: `${machine.id}:${session.projectKey}`, projectName: session.projectName },
    session,
    mark,
  };
}

export function inNameOrder(linked: readonly LinkedMachineSessions[]): LinkedMachineSessions[] {
  return [...linked].sort((left, right) => byText(left.machine.name, right.machine.name) || byText(left.machine.id, right.machine.id));
}

function remoteRowsById(linked: readonly LinkedMachineSessions[]): Map<string, RemoteRosterRow> {
  const rows = inNameOrder(linked).flatMap(({ machine, sessions }) => sessions.map((session) => rosterRowOf(machine, session)));
  return new Map(rows.map((row) => [row.id, row]));
}

function nearestHomeOwnerIdOf(ownerId: string | null, ownerIdByRemoteRowId: ReadonlyMap<string, string | null>): string | null {
  const passedIds = new Set<string>();
  let nearestId = ownerId;
  while (nearestId !== null && ownerIdByRemoteRowId.has(nearestId)) {
    if (passedIds.has(nearestId)) return null;
    passedIds.add(nearestId);
    nearestId = ownerIdByRemoteRowId.get(nearestId) ?? null;
  }
  return nearestId;
}

export function joinedRosterRows<HomeRow extends { id: string; ownerId: string | null }>(homeRows: readonly HomeRow[], linked: readonly LinkedMachineSessions[]): (HomeRow | RemoteRosterRow)[] {
  const remoteRowById = remoteRowsById(linked);
  if (remoteRowById.size === 0) return [...homeRows];
  const homeIds = new Set(homeRows.map(({ id }) => id));
  const firstRowIdBySessionId = new Map([...remoteRowById.values()].reverse().map(({ id, session }) => [session.id, id]));
  const ownerRowIdOf = (parentSessionId: string | null, machineId: string | null) => {
    if (parentSessionId === null || homeIds.has(parentSessionId)) return parentSessionId;
    const sameMachineRow = machineId === null ? undefined : remoteRowById.get(remoteRowIdOf(machineId, parentSessionId));
    return sameMachineRow?.id ?? firstRowIdBySessionId.get(parentSessionId) ?? null;
  };
  const remoteRows = [...remoteRowById.values()].map((row) => ({ ...row, ownerId: ownerRowIdOf(row.session.parentSessionId, row.machineId) }));
  const ownerIdByRemoteRowId = new Map(remoteRows.map(({ id, ownerId }) => [id, ownerId]));
  const joinedHomeRows = homeRows.map((row) => {
    const ownerId = ownerRowIdOf(row.ownerId, null);
    return { ...row, ownerId, nearestHomeOwnerId: nearestHomeOwnerIdOf(ownerId, ownerIdByRemoteRowId) };
  });
  return [...joinedHomeRows, ...remoteRows];
}

export function isRemoteRow(row: object): row is RemoteRosterRow {
  return 'mark' in row;
}

export function remoteStartOf(rows: readonly object[]): RemoteStart | null {
  if (!rows.every(isRemoteRow)) return null;
  const startRow = rows.find(({ mark }) => mark.canOpenFrame && !isLastKnown(mark));
  return startRow ? { machineId: startRow.machineId, sessionId: startRow.session.id } : null;
}

export function remoteRowViewOf({ id, session, mark }: RemoteRosterRow, isOwned: boolean, isViewed: boolean): RemoteRowView {
  return { variant: 'remote', key: id, session, mark, isOwned, isViewed };
}

export function machinesGroupOf(linked: readonly LinkedMachineSessions[], foldedKeys: ReadonlySet<string>): MachinesGroupModel | null {
  if (linked.length === 0) return null;
  const lines = inNameOrder(linked).map(({ machine }) => lineOf(machine));
  return {
    header: { key: MACHINES_GROUP_KEY, label: 'Machines', projectPath: null, remoteStart: null, sessionCount: lines.length, isFolded: foldedKeys.has(MACHINES_GROUP_KEY), hasWaitingSession: lines.some(({ reasonText, updateStatus }) => reasonText !== null || updateStatus?.tone === 'error') },
    lines,
  };
}
