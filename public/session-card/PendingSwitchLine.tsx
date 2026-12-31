import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountCardLine } from './CardLine.tsx';
import type { CardLine } from './CardLine.tsx';
import type { PendingSwitchBanner } from './switch-model-core.ts';

function PendingSwitchLine(props: { model: PendingSwitchBanner; onCancel: () => void }): JSX.Element {
  return (
    <>
      <p class="session-attention-note-text">{props.model.text}</p>
      <Show when={props.model.canCancel}>
        <Button variant="quiet" size="small" label="Cancel" onClick={() => props.onCancel()} />
      </Show>
    </>
  );
}

export function mountPendingSwitchLine(
  nextSibling: HTMLElement,
  model: PendingSwitchBanner,
  onCancel: () => void,
): CardLine<PendingSwitchBanner> {
  return mountCardLine('session-attention-note', nextSibling, model, (read) => (
    <PendingSwitchLine model={read()} onCancel={onCancel} />
  ));
}
