import { Show, createEffect, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { confirmServerRestart } from '../server-power.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { MachineMark } from './MachineMark.tsx';
import { startMachineUpdate } from './machine-update.ts';
import type { UpdateStatus } from './machine-update.ts';
import type { MachineLineModel } from './machines-core.ts';
import { WakeButton, WakeStatusLine } from './WakeControl.tsx';

const STARTING_UPDATE: UpdateStatus = { tone: 'busy', text: 'Starting the update session.' };
const START_FAILED: UpdateStatus = { tone: 'error', text: 'The update session did not start.' };

export function MachineLine(props: { line: MachineLineModel }): JSX.Element {
  const [manualUpdateStatus, setManualUpdateStatus] = createSignal<UpdateStatus | null>(null);
  let manualAttempt = 0;
  createEffect(
    () => `${props.line.id}|${String(props.line.canUpdate)}|${props.line.updateStatus?.tone ?? ''}|${props.line.updateStatus?.text ?? ''}`,
    () => {
      manualAttempt += 1;
      setManualUpdateStatus(null);
    },
  );
  const isStarting = () => props.line.canUpdate && manualUpdateStatus()?.tone === 'busy';
  const shownUpdateStatus = () => (props.line.canUpdate ? manualUpdateStatus() : null) ?? props.line.updateStatus;
  const startUpdate = (): void => {
    manualAttempt += 1;
    const attempt = manualAttempt;
    setManualUpdateStatus(STARTING_UPDATE);
    startMachineUpdate(props.line.id).then(
      (outcome) => { if (attempt === manualAttempt && props.line.canUpdate) setManualUpdateStatus(outcome); },
      () => { if (attempt === manualAttempt && props.line.canUpdate) setManualUpdateStatus(START_FAILED); },
    );
  };

  return (
    <li class="machine-line" data-machine={props.line.id} data-link={props.line.state}>
      <div class="machine-line-head">
        <div role="status"><MachineMark mark={props.line} /></div>
        <Show when={props.line.canRestartSelf}>
          <Button variant="quiet" size="small" label="Restart" ariaLabel="Restart Glimmervoid" action="restart-server" onClick={confirmServerRestart} />
        </Show>
        <Show when={props.line.canUpdate}>
          <Button variant="quiet" size="small" label="Update" ariaLabel={`Update ${props.line.name}`} action="update-machine" disabled={isStarting()} onClick={startUpdate} />
        </Show>
        <Show when={props.line.canWake}><WakeButton machine={props.line} /></Show>
      </div>
      <Show when={props.line.canWake}><WakeStatusLine machine={props.line} class="machine-line-note" /></Show>
      <Show when={props.line.canWake ? null : props.line.reasonText}>{(reasonText) => <p class="machine-line-note" role="status">{reasonText()}</p>}</Show>
      <Show when={props.line.partialText}>{(partialText) => <p class="machine-line-note">{partialText()}</p>}</Show>
      <Show when={props.line.canUpdate || shownUpdateStatus() !== null}>
        <ActionStatusLine class="machine-line-note" tone={shownUpdateStatus()?.tone ?? null} text={shownUpdateStatus()?.text ?? ''} />
      </Show>
    </li>
  );
}
