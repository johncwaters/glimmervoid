import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { MachineMark } from './MachineMark.tsx';
import { Button } from '../ui/Button.tsx';
import type { MachineLineModel } from './machines-core.ts';

export function MachineLine(props: { line: MachineLineModel; onOpenWhole: (machineId: string) => void }): JSX.Element {
  return (
    <li class="machine-line" data-machine={props.line.id} data-link={props.line.state} data-viewed={props.line.isViewed ? '' : undefined}>
      <div class="machine-line-head">
        <div role="status"><MachineMark mark={props.line} /></div>
        <Show when={props.line.canOpenWhole}>
          <Button variant="quiet" size="small" label="Whole dashboard" ariaLabel={`Whole dashboard of ${props.line.name}`} action="open-whole-dashboard" onClick={() => props.onOpenWhole(props.line.id)} />
        </Show>
      </div>
      <Show when={props.line.reasonText}>{(reasonText) => <p class="machine-line-note" role="status">{reasonText()}</p>}</Show>
      <Show when={props.line.partialText}>{(partialText) => <p class="machine-line-note">{partialText()}</p>}</Show>
    </li>
  );
}
