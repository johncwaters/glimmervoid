import type { LinkedGrouping } from '../focus-view/roster-groups-core.ts';
import type { SessionRow } from '../attention-core.ts';
import { orderRoster } from '../attention-core.ts';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { quickAddSession } from '../session-actions.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { homeRepositories, linkedMachines } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { RemoteView } from './machine-frame-core.ts';
import { openRemoteView, shownRemoteView } from './machine-frame-host.ts';
import { isRemoteRow, joinedRosterRows, machinesGroupOf, markOf, remoteRowIdOf } from './machines-core.ts';
import type { MachineMarkModel, MachinesGroupModel, RemoteRosterRow } from './machines-core.ts';

export type HomeRosterRow = SessionRow<SessionUi, string | null>;
export type RosterRow = HomeRosterRow | RemoteRosterRow;

export function isHomeRow(row: RosterRow): row is HomeRosterRow {
  return !isRemoteRow(row);
}

export function orderedRosterRows(homeRows: readonly HomeRosterRow[], savedOrder: readonly string[]): RosterRow[] {
  return orderRoster<RosterRow>(joinedRosterRows(homeRows, linkedMachines()), savedOrder);
}

export function linkedGrouping(): LinkedGrouping<RosterRow> | null {
  if (linkedMachines().length === 0) return null;
  return { homeRepositories: homeRepositories(), remotePlaceOf: (row) => (isRemoteRow(row) ? row.place : null) };
}

export function createMachinesGroupView(foldedKeys: ReadonlySet<string> = new Set()) {
  const group = createSyncedSignal<MachinesGroupModel | null>(null);
  return {
    read: group.read,
    hasMachines: () => group.peek() !== null,
    refresh: () => { group.update(machinesGroupOf(linkedMachines(), foldedKeys, shownWholeMachineId())); },
  };
}

export function addSessionToGroup({ projectPath, label, remoteStart }: RosterGroupHeaderModel): void {
  if (remoteStart === null) {
    quickAddSession(projectPath, label);
    return;
  }
  openRemoteView({ machineId: remoteStart.machineId, view: { kind: 'add-session', startBesideSessionId: remoteStart.sessionId } });
}

export function remoteSessionViewOf(rowId: string): RemoteView | null {
  for (const { machine, sessions } of linkedMachines()) {
    if (machine.state !== 'connected') continue;
    const session = sessions.find(({ id }) => remoteRowIdOf(machine.id, id) === rowId);
    if (session) return { machineId: machine.id, view: { kind: 'session', sessionId: session.id } };
  }
  return null;
}

export function shownRemoteRowId(): string | null {
  const shown = shownRemoteView();
  return shown?.view.kind === 'session' ? remoteRowIdOf(shown.machineId, shown.view.sessionId) : null;
}

export function shownRemoteMark(): MachineMarkModel | null {
  const machine = linkedMachines().find((linked) => linked.machine.id === shownRemoteView()?.machineId)?.machine;
  return machine ? markOf(machine) : null;
}

function shownWholeMachineId(): string | null {
  const shown = shownRemoteView();
  return shown?.view.kind === 'whole-dashboard' ? shown.machineId : null;
}
