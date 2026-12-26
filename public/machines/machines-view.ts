import type { LinkedGrouping, RemotePlace } from '../focus-view/roster-groups-core.ts';
import type { SessionRow } from '../attention-core.ts';
import { orderRoster } from '../attention-core.ts';
import type { RosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { quickAddSession, readRemovalRow } from '../session-actions.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { homeRepositories, linkedMachines } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { isRemoteRow, joinedRosterRows, machinesGroupOf } from './machines-core.ts';
import type { MachinesGroupModel, RemoteRosterRow } from './machines-core.ts';
import { startBesideMachineSession } from './machine-sessions.ts';

export type HomeRosterRow = SessionRow<SessionUi, string | null> & { machinePlace?: RemotePlace };
export type RosterRow = HomeRosterRow | RemoteRosterRow;

export function isHomeRow(row: RosterRow): row is HomeRosterRow {
  return !isRemoteRow(row);
}

export function orderedRosterRows(homeRows: readonly HomeRosterRow[], savedOrder: readonly string[]): RosterRow[] {
  return orderRoster<RosterRow>(joinedRosterRows(homeRows, linkedMachines()), savedOrder).map(asRemovalRow);
}

function asRemovalRow(row: RosterRow): RosterRow {
  const removalRow = isRemoteRow(row) ? readRemovalRow(row.session.id, row.machineId) : null;
  return removalRow && isRemoteRow(row) ? { ...removalRow, ownerId: row.ownerId, machinePlace: row.place } : row;
}

export function linkedGrouping(): LinkedGrouping<RosterRow> | null {
  if (linkedMachines().length === 0) return null;
  return { homeRepositories: homeRepositories(), remotePlaceOf: (row) => (isRemoteRow(row) ? row.place : row.machinePlace ?? null) };
}

export function createMachinesGroupView(foldedKeys: ReadonlySet<string> = new Set()) {
  const group = createSyncedSignal<MachinesGroupModel | null>(null);
  return {
    read: group.read,
    hasMachines: () => group.peek() !== null,
    refresh: () => { group.update(machinesGroupOf(linkedMachines(), foldedKeys)); },
  };
}

export function addSessionToGroup({ projectPath, label, remoteStart }: RosterGroupHeaderModel): void {
  if (remoteStart === null) {
    quickAddSession(projectPath, label);
    return;
  }
  startBesideMachineSession(remoteStart, label);
}
