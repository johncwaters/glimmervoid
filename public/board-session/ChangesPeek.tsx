import { For, createEffect, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ReaderFile } from '../review/review-reader-core.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

export type ChangedFile = Pick<ReaderFile, 'path' | 'added' | 'removed' | 'patch'>;

export interface ChangesPeekHandle {
  element: HTMLElement;
  show(files: readonly ChangedFile[], left: number, top: number): void;
  moveTo(left: number, top: number): void;
  hide(): void;
}

interface PeekFacts {
  files: readonly ChangedFile[];
  isHidden: boolean;
  left: number;
  top: number;
}

function ChangesPeek(props: { files: readonly ChangedFile[]; openFile: (file: ChangedFile) => void }): JSX.Element {
  return (
    <For each={props.files}>
      {(file) => (
        <div class="bs-changes-row">
          <Pressable class="bs-changes-path" text={file.path} onClick={() => props.openFile(file)} />
          <span class="bs-changes-counts">
            <span class="bs-changes-added">{`+${file.added}`}</span>
            <span class="bs-changes-removed">{`-${file.removed}`}</span>
          </span>
        </div>
      )}
    </For>
  );
}

export function createChangesPeek(openFile: (file: ChangedFile) => void): ChangesPeekHandle {
  const element = (<div class="bs-changes" hidden />) as HTMLElement;
  const facts = createSyncedSignal<PeekFacts>({ files: [], isHidden: true, left: 0, top: 0 });
  mountIsland(element, () => {
    createEffect(facts.read, (shown) => {
      element.hidden = shown.isHidden;
      element.style.transform = `translate(${shown.left}px, ${shown.top}px)`;
    });
    return <ChangesPeek files={facts.read().files} openFile={openFile} />;
  }, { lifecycleHost: document.documentElement });

  return {
    element,
    show: (files, left, top) => {
      facts.update({ files, isHidden: files.length === 0, left, top });
      flush();
    },
    moveTo: (left, top) => {
      facts.update((previous) => ({ ...previous, left, top }));
      flush();
    },
    hide: () => {
      facts.update((previous) => ({ ...previous, isHidden: true }));
      flush();
    },
  };
}
