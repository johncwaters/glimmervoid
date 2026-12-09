import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { inputBufferViewModelOf } from './input-buffer-core.ts';
import type { InputBufferSnapshot } from './input-buffer-core.ts';

interface InputBufferBarOptions {
  readSnapshot: () => InputBufferSnapshot;
  onCopy: (text: string) => void;
  onDiscard: () => void;
  onSend: () => void;
}

function InputBufferBar(props: InputBufferBarOptions): JSX.Element {
  const viewModel = createMemo(() => inputBufferViewModelOf(props.readSnapshot()));
  return (
    <Show when={viewModel().isVisible}>
      <div class="terminal-input-buffer" data-mode={props.readSnapshot().mode}>
        <span class="terminal-input-buffer-status">{viewModel().statusText}</span>
        <Show when={viewModel().previewText !== ''}>
          <pre class="terminal-input-buffer-preview">{viewModel().previewText}</pre>
        </Show>
        <div class="terminal-input-buffer-actions">
          <Show when={viewModel().previewText !== ''}>
            <Button variant="secondary" size="small" label="Copy" onClick={() => props.onCopy(viewModel().previewText)} />
          </Show>
          <Button variant="secondary" size="small" label="Discard" onClick={() => props.onDiscard()} />
          <Show when={viewModel().canSend}>
            <Button variant="primary" size="small" label="Send" onClick={() => props.onSend()} />
          </Show>
        </div>
      </div>
    </Show>
  );
}

export function mountInputBufferBar(slot: HTMLElement, options: InputBufferBarOptions): () => void {
  return mountIsland(slot, () => <InputBufferBar {...options} />, { lifecycleHost: document.body });
}
