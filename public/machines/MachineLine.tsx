import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MachineMark } from './MachineMark.tsx';
import type { MachineLineModel } from './machines-core.ts';

export function MachineLine(props: { line: MachineLineModel }): JSX.Element {
  return (
    <li class="machine-line" data-machine={props.line.id} data-link={props.line.state}>
      <div class="machine-line-head">
        <div role="status"><MachineMark mark={props.line} /></div>
      </div>
      <Show when={props.line.reasonText}>{(reasonText) => <p class="machine-line-note" role="status">{reasonText()}</p>}</Show>
      <Show when={props.line.partialText}>{(partialText) => <p class="machine-line-note">{partialText()}</p>}</Show>
    </li>
  );
}
