import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { RosterGroupHeader } from '../focus-view/RosterGroupHeader.tsx';
import { MachineHeader } from './MachineHeader.tsx';
import { RemoteSessionRow } from './RemoteSessionRow.tsx';
import type { MachineSectionModel } from './machines-core.ts';

interface MachineSectionsProps {
  sections: readonly MachineSectionModel[];
  listClass: string;
  canFold?: boolean;
  onAdd: (path: string | undefined, label: string | undefined) => void;
}

export function MachineSections(props: MachineSectionsProps): JSX.Element {
  return (
    <For each={props.sections} keyed={(section) => section.id}>
      {(section) => (
        <>
          <MachineHeader header={section().header} />
          <For each={section().groups} keyed={(group) => group.header.key}>
            {(group) => (
              <>
                <RosterGroupHeader group={group().header} onAdd={props.onAdd} canFold={props.canFold} />
                <ul
                  class={['remote-session-list', props.listClass]}
                  aria-label={group().listLabel}
                  data-folded={String(group().header.isFolded)}
                  data-last-known={section().isLastKnown ? '' : undefined}
                >
                  <For each={group().rows} keyed={(row) => row.session.id}>{(row) => <RemoteSessionRow row={row()} />}</For>
                </ul>
              </>
            )}
          </For>
        </>
      )}
    </For>
  );
}
