import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { DISPLAY_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import type { MachineMarkModel } from './machines-core.ts';

export function MachineMark(props: { mark: MachineMarkModel }): JSX.Element {
  return (
    <span class="machine-mark" data-link={props.mark.state}>
      {createLineIcon(DISPLAY_ICON_PATH)}
      <span class="machine-mark-name">{props.mark.name}</span>
      <Show when={props.mark.stateText}>{(stateText) => <span class="machine-mark-state">{stateText()}</span>}</Show>
    </span>
  );
}
