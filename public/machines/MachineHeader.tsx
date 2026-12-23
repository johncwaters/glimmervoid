import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { MachineHeaderModel } from './machines-core.ts';

export function MachineHeader(props: { header: MachineHeaderModel }): JSX.Element {
  return (
    <div class="machine-header" data-machine={props.header.id ?? undefined} data-link={props.header.state}>
      <div class="machine-header-line">
        <h3 class="machine-header-name">{props.header.title}</h3>
        <span class="machine-header-state" role="status">{props.header.stateText ?? ''}</span>
      </div>
      <Show when={props.header.reasonText}>
        {(reasonText) => <p class="machine-header-reason" role="status">{reasonText()}</p>}
      </Show>
    </div>
  );
}
