import { For, Show, createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import { WAKES_HINT, WAKES_LIST_LABEL } from './session-wakes-core.ts';
import type { WakeRow } from './session-wakes-core.ts';

interface WakesDialogOptions {
  readRows: () => WakeRow[];
  isCancelPending: (wakeId: string) => boolean;
  cancelWake: (wakeId: string) => void;
  keepFocus: (list: HTMLElement, focusedBefore: Element | null) => void;
}

function WakesDialog(props: WakesDialogOptions & { onClose: () => void }): JSX.Element {
  let list: HTMLUListElement | undefined;

  createEffect(
    () => ({ pendingRows: props.readRows().map((row) => props.isCancelPending(row.id)), focusedBefore: document.activeElement }),
    ({ focusedBefore }) => { if (list) props.keepFocus(list, focusedBefore); },
  );

  return (
    <Dialog title="Wakes" cancelLabel="Close" defaultAction="cancel" onClose={() => props.onClose()}>
      <p class="dialog-message">{WAKES_HINT}</p>
      <ul ref={(element) => { list = element; }} class="session-wake-rows" aria-label={WAKES_LIST_LABEL}>
        <For each={props.readRows()} keyed={(row) => row.id}>
          {(row) => (
            <li class="session-wake-row" data-wake-id={row().id}>
              <span class="session-wake-row-details">
                <span class="session-wake-row-time">{row().timeText}</span>
                <span class="session-wake-row-schedule">{row().scheduleText}</span>
                <span class="session-wake-row-text">{row().text}</span>
              </span>
              <Button variant="quiet" size="small" label="Cancel wake" ariaLabel={row().cancelLabel} disabled={props.isCancelPending(row().id)} onClick={() => props.cancelWake(row().id)} />
            </li>
          )}
        </For>
      </ul>
      <Show when={props.readRows().length === 0}>
        <EmptyState variant="boxed" text="No wakes are set for this session." />
      </Show>
    </Dialog>
  );
}

export function showWakesDialog(options: WakesDialogOptions): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => WakesDialog({ ...options, onClose: close }));
}
