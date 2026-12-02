import { createEffect, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { errorMessage } from '#shared/text.ts';
import { mountPatchDiff } from '../review/diff-view.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { isModalOpen } from '../ui/modal-state.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { ChangedFile } from './ChangesPeek.tsx';

export interface DiffPanelHandle {
  element: HTMLElement;
  open(file: ChangedFile): void;
  close(): void;
}

interface DiffPanelFacts {
  isHidden: boolean;
  path: string;
  failureText: string | null;
  diffHost: HTMLElement | null;
}

interface DiffPanelProps {
  facts: DiffPanelFacts;
  close: () => void;
  takeCloseButton: (element: HTMLButtonElement) => void;
}

function StudioDiffPanel(props: DiffPanelProps): JSX.Element {
  return (
    <>
      <div class="bs-diff-head">
        <p class="bs-diff-title">{props.facts.path}</p>
        <Button variant="quiet" size="small" textCase="inline" label="Close" shortcutKey="Esc" onClick={props.close} ref={props.takeCloseButton} />
      </div>
      <p class="bs-failure" hidden={props.facts.failureText === null}>{props.facts.failureText ?? ''}</p>
      <div class="bs-diff-body">{props.facts.diffHost}</div>
    </>
  );
}

export function createDiffPanel(): DiffPanelHandle {
  const element = (<aside class="bs-diff-panel" hidden />) as HTMLElement;
  const facts = createSyncedSignal<DiffPanelFacts>({ isHidden: true, path: '', failureText: null, diffHost: null });
  let closeButton: HTMLButtonElement | undefined;
  let destroyShown: (() => void) | null = null;
  let openSerial = 0;
  const close = () => {
    openSerial += 1;
    destroyShown?.();
    destroyShown = null;
    facts.update((previous) => ({ ...previous, isHidden: true, diffHost: null }));
    flush();
  };
  mountIsland(element, () => {
    createEffect(() => facts.read().isHidden, (isHidden) => {
      element.hidden = isHidden;
    });
    return <StudioDiffPanel facts={facts.read()} close={close} takeCloseButton={(button) => { closeButton = button; }} />;
  }, { lifecycleHost: document.documentElement });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || element.hidden || isModalOpen()) return;
    event.preventDefault();
    close();
  });

  return {
    element,
    open: (file) => {
      close();
      const serial = openSerial;
      const diffHost = (<div class="bs-diff-host" />) as HTMLElement;
      facts.update({ isHidden: false, path: file.path, failureText: null, diffHost });
      flush();
      closeButton?.focus();
      mountPatchDiff(diffHost, file.patch, 'unified')
        .then((mounted) => {
          if (serial !== openSerial) return mounted.destroy();
          destroyShown = mounted.destroy;
        })
        .catch((error: unknown) => {
          if (serial !== openSerial) return;
          facts.update((previous) => ({ ...previous, failureText: errorMessage(error) }));
          flush();
        });
    },
    close,
  };
}
