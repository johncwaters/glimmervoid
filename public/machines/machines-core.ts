import type { LinkedMachine, LinkedMachineState, MachineReasonCode, SessionSummary } from '#shared/contracts/machines.ts';
import { STATES } from '#shared/states.ts';
import type { AttentionCounts } from '../attention-core.ts';
import { countAttentionByKind, orderRoster } from '../attention-core.ts';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import type { LinkedMachineSessions } from '../state/collections/machines.ts';

export interface MachineHeaderModel {
  id: string | null;
  title: string;
  state: LinkedMachineState;
  stateText: string | null;
  reasonText: string | null;
}

export interface RemoteRowModel {
  session: SessionSummary;
  isLastKnown: boolean;
  isOwned: boolean;
}

interface RemoteGroupModel {
  header: RosterGroupHeaderModel;
  listLabel: string;
  rows: RemoteRowModel[];
}

export interface MachineSectionModel {
  id: string;
  header: MachineHeaderModel;
  isLastKnown: boolean;
  groups: RemoteGroupModel[];
}

export interface MachinesModel {
  home: MachineHeaderModel | null;
  sections: MachineSectionModel[];
  attention: { counts: AttentionCounts; steppedOverCount: number };
}

export const NO_MACHINES: MachinesModel = { home: null, sections: [], attention: { counts: { waitingCount: 0, finishedCount: 0, failedCount: 0 }, steppedOverCount: 0 } };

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

function canOpenRemoteRow(_session: SessionSummary): boolean {
  return false;
}

function headerOf(machine: LinkedMachine): MachineHeaderModel {
  return { id: machine.id, title: machine.name, state: machine.state, stateText: STATE_TEXT[machine.state], reasonText: machine.reason === null ? null : REASON_TEXT[machine.reason.code] };
}

function isParentOwned(session: SessionSummary): boolean {
  if (session.state === STATES.WAITING) return !session.needsOperator;
  return session.parentSessionId !== null;
}

function attentionRowOf(session: SessionSummary) {
  return { state: session.state, unseenOutcome: session.unseenOutcome, attentionOwner: isParentOwned(session) ? 'parent' as const : 'operator' as const };
}

function countedSessions({ machine, sessions }: LinkedMachineSessions): SessionSummary[] {
  if (machine.state !== 'connected') return [];
  return sessions.filter((session) => Object.values(countAttentionByKind([attentionRowOf(session)])).some((count) => count > 0));
}

function groupsOf({ machine, sessions }: LinkedMachineSessions, foldedKeys: ReadonlySet<string>): RemoteGroupModel[] {
  const isLastKnown = machine.state !== 'connected';
  const sessionIds = new Set(sessions.map(({ id }) => id));
  const ordered = orderRoster(sessions.map((session) => ({ id: session.id, isDormant: session.state === STATES.DORMANT, ownerId: session.parentSessionId, session })));
  const projectNameByKey = new Map(sessions.map(({ projectKey, projectName }) => [projectKey, projectName]));
  const projects = [...projectNameByKey].sort(([leftKey, leftName], [rightKey, rightName]) => byText(leftName, rightName) || byText(leftKey, rightKey));
  return projects.map(([projectKey, projectName]) => {
    const key = `${machine.id}:${projectKey}`;
    const rows = ordered.filter(({ session }) => session.projectKey === projectKey)
      .map(({ session }) => ({ session, isLastKnown, isOwned: session.parentSessionId !== null && sessionIds.has(session.parentSessionId) }));
    return {
      header: { key, label: projectName, projectPath: null, sessionCount: rows.length, isFolded: foldedKeys.has(key), hasWaitingSession: !isLastKnown && rows.some(({ session }) => session.needsOperator) },
      listLabel: `${projectName} sessions on ${machine.name}`,
      rows,
    };
  });
}

export function machinesModelOf(linked: readonly LinkedMachineSessions[], homeName: string, foldedKeys: ReadonlySet<string>): MachinesModel {
  if (linked.length === 0) return NO_MACHINES;
  const byName = [...linked].sort((left, right) => byText(left.machine.name, right.machine.name) || byText(left.machine.id, right.machine.id));
  const counted = byName.flatMap(countedSessions);
  return {
    home: { id: null, title: `${homeName} (this machine)`, state: 'connected', stateText: null, reasonText: null },
    sections: byName.map((entry) => ({ id: entry.machine.id, header: headerOf(entry.machine), isLastKnown: entry.machine.state !== 'connected', groups: groupsOf(entry, foldedKeys) })),
    attention: { counts: countAttentionByKind(counted.map(attentionRowOf)), steppedOverCount: counted.filter((session) => !canOpenRemoteRow(session)).length },
  };
}

export function sumAttention(local: AttentionCounts, remote: AttentionCounts): AttentionCounts {
  return {
    waitingCount: local.waitingCount + remote.waitingCount,
    finishedCount: local.finishedCount + remote.finishedCount,
    failedCount: local.failedCount + remote.failedCount,
  };
}
