import type { JSX } from '@solidjs/web';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { wakeAskOf, wakeMachine } from './machine-wake.ts';
import { wakeStatusOf } from './machines-core.ts';
import type { WakeableMachine } from './machines-core.ts';

export function WakeButton(props: { machine: WakeableMachine }): JSX.Element {
  const isWaking = () => wakeStatusOf(props.machine, wakeAskOf(props.machine.id))?.tone === 'busy';
  return (
    <Button
      variant="quiet"
      size="small"
      label="Wake"
      ariaLabel={`Wake ${props.machine.name}`}
      action="wake-machine"
      disabled={isWaking()}
      onClick={() => { wakeMachine(props.machine.id).catch((error: unknown) => { console.warn('[machines] the wake control failed', error); }); }}
    />
  );
}

export function WakeStatusLine(props: { machine: WakeableMachine; class: string }): JSX.Element {
  const status = () => wakeStatusOf(props.machine, wakeAskOf(props.machine.id));
  return <ActionStatusLine class={props.class} tone={status()?.tone ?? null} text={status()?.text ?? ''} />;
}
