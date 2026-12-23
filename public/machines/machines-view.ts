import type { AttentionTile, SessionRow } from '../attention-core.ts';
import { countAttentionByKind } from '../attention-core.ts';
import { paintAttentionBanner } from '../focus-view/AttentionBanner.tsx';
import { homeMachineName, linkedMachines } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { NO_MACHINES, machinesModelOf, sumAttention } from './machines-core.ts';
import type { MachinesModel } from './machines-core.ts';

export function createMachinesView(foldedKeys: ReadonlySet<string> = new Set()) {
  const model = createSyncedSignal<MachinesModel>(NO_MACHINES);
  return {
    read: model.read,
    hasMachines: () => model.peek().home !== null,
    refresh: () => { model.update(machinesModelOf(linkedMachines(), homeMachineName(), foldedKeys)); },
    paintBanner: (banner: HTMLElement, localRows: readonly SessionRow<unknown, unknown>[], tiles: readonly AttentionTile[]) => {
      const { counts, steppedOverCount } = model.peek().attention;
      paintAttentionBanner(banner, sumAttention(countAttentionByKind(localRows), counts), tiles, steppedOverCount);
    },
  };
}

export function revealWaitingRemoteRow(list: HTMLElement | null): void {
  list?.querySelector('[data-needs-operator]')?.scrollIntoView({ block: 'nearest' });
}
