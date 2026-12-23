import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { RosterGroupHeader } from '../focus-view/RosterGroupHeader.tsx';
import { MachineLine } from './MachineLine.tsx';
import type { MachinesGroupModel } from './machines-core.ts';

export function MachinesGroup(props: { group: MachinesGroupModel; listClass: string; canFold?: boolean; onOpenWhole: (machineId: string) => void }): JSX.Element {
  return (
    <div class="machines-group">
      <RosterGroupHeader group={props.group.header} onAdd={() => {}} canFold={props.canFold} foldLabel="Linked machines" />
      <ul class={['machines-group-lines', props.listClass]} aria-label="Linked machines" data-folded={String(props.group.header.isFolded)}>
        <For each={props.group.lines} keyed={(line) => line.id}>{(line) => <MachineLine line={line()} onOpenWhole={props.onOpenWhole} />}</For>
      </ul>
    </div>
  );
}
