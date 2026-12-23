import type { LinkedMachine, LinkedMachineState, MachineReasonCode, SessionSummary } from '#shared/contracts/machines.ts';
import type { AttentionOwner, UnseenOutcome } from '#shared/contracts/session.ts';
import { STATES } from '#shared/states.ts';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import type { RemotePlace } from '../focus-view/roster-groups-core.ts';
import type { LinkedMachineSessions } from '../state/collections/machines.ts';

export interface MachineMarkModel {
  name: string;
  state: LinkedMachineState;
  stateText: string | null;
}

export interface MachineLineModel extends MachineMarkModel {
  id: string;
  reasonText: string | null;
  partialText: string | null;
}

export interface MachinesGroupModel {
  header: RosterGroupHeaderModel;
  lines: MachineLineModel[];
}

export interface RemoteRosterRow {
  id: string;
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
};

const byText = (left: string, right: string) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });

export function isLastKnown(mark: MachineMarkModel): boolean {
  return mark.state !== 'connected';
}

function markOf(machine: LinkedMachine): MachineMarkModel {
  return { name: machine.name, state: machine.state, stateText: STATE_TEXT[machine.state] };
}

function lineOf(machine: LinkedMachine): MachineLineModel {
  return {
    ...markOf(machine),
    id: machine.id,
    reasonText: machine.reason === null ? null : REASON_TEXT[machine.reason.code],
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
    id: session.id,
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

function inNameOrder(linked: readonly LinkedMachineSessions[]): LinkedMachineSessions[] {
  return [...linked].sort((left, right) => byText(left.machine.name, right.machine.name) || byText(left.machine.id, right.machine.id));
}

export function remoteRosterRowsOf(linked: readonly LinkedMachineSessions[], isHomeSession: (sessionId: string) => boolean): RemoteRosterRow[] {
  const rowById = new Map<string, RemoteRosterRow>();
  for (const { machine, sessions } of inNameOrder(linked)) {
    for (const session of sessions) {
      if (!isHomeSession(session.id) && !rowById.has(session.id)) rowById.set(session.id, rosterRowOf(machine, session));
    }
  }
  return [...rowById.values()];
}

export function isRemoteRow(row: object): row is RemoteRosterRow {
  return 'mark' in row;
}

export function remoteRowViewOf({ id, ownerId, session, mark }: RemoteRosterRow, isListed: (sessionId: string) => boolean): RemoteRowView {
  return { variant: 'remote', key: `remote:${id}`, session, mark, isOwned: ownerId !== null && isListed(ownerId) };
}

export function machinesGroupOf(linked: readonly LinkedMachineSessions[], foldedKeys: ReadonlySet<string>): MachinesGroupModel | null {
  if (linked.length === 0) return null;
  const lines = inNameOrder(linked).map(({ machine }) => lineOf(machine));
  return {
    header: { key: MACHINES_GROUP_KEY, label: 'Machines', projectPath: null, sessionCount: lines.length, isFolded: foldedKeys.has(MACHINES_GROUP_KEY), hasWaitingSession: lines.some(({ reasonText }) => reasonText !== null) },
    lines,
  };
}
