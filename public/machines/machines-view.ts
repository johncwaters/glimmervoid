import type { LinkedGrouping } from '../focus-view/roster-groups-core.ts';
import { paintAttentionBanner } from '../focus-view/AttentionBanner.tsx';
import type { AttentionTile, SessionRow } from '../attention-core.ts';
import { countAttentionByKind, jumpTargetCount, orderRoster } from '../attention-core.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { homeRepositories, linkedMachines } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { isRemoteRow, machinesGroupOf, remoteRosterRowsOf } from './machines-core.ts';
import type { MachinesGroupModel, RemoteRosterRow } from './machines-core.ts';

export type HomeRosterRow = SessionRow<SessionUi, string | null>;
export type RosterRow = HomeRosterRow | RemoteRosterRow;

export function isHomeRow(row: RosterRow): row is HomeRosterRow {
  return !isRemoteRow(row);
}

export function orderedRosterRows(homeRows: readonly HomeRosterRow[], savedOrder: readonly string[]): RosterRow[] {
  const homeIds = new Set(homeRows.map(({ id }) => id));
  return orderRoster<RosterRow>([...homeRows, ...remoteRosterRowsOf(linkedMachines(), (sessionId) => homeIds.has(sessionId))], savedOrder);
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
    refresh: () => { group.update(machinesGroupOf(linkedMachines(), foldedKeys)); },
  };
}

export function paintRosterBanner(banner: HTMLElement, rows: readonly RosterRow[], tiles: readonly AttentionTile[]): void {
  const steppedOverCount = jumpTargetCount(countAttentionByKind(rows.filter(isRemoteRow)));
  paintAttentionBanner(banner, countAttentionByKind(rows), tiles, steppedOverCount);
}

export function revealWaitingRemoteRow(list: HTMLElement | null): void {
  list?.querySelector('[data-needs-operator]')?.scrollIntoView({ block: 'nearest' });
}
