import type { JSX } from '@solidjs/web';
import { createLineIcon } from '../svg-dom.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';

const NO_REPO_TEXT = 'No repo';
const CARET_ICON_PATH = 'M4 6l4 4 4-4';

export interface StudioChrome {
  root: HTMLElement;
  topLeft: HTMLElement;
  noRepoChip: HTMLButtonElement;
  notice: HTMLElement;
  dockSlot: HTMLElement;
  inspectorHost: HTMLElement;
}

function NoRepoChip(props: { onPress: () => void; takeChip: (element: HTMLButtonElement) => void }): JSX.Element {
  return (
    <Pressable class="bs-chip" aria-haspopup="menu" aria-expanded="false" data-action="board-session-repo" onClick={() => props.onPress()} ref={props.takeChip}>
      <span class="bs-chip-name">{NO_REPO_TEXT}</span>
      {createLineIcon(CARET_ICON_PATH, '1.5')}
    </Pressable>
  );
}

export function createStudioChrome(onChipPress: () => void): StudioChrome {
  const topLeft = (<div class="bs-top-left" />) as HTMLElement;
  let noRepoChip!: HTMLButtonElement;
  mountIsland(topLeft, () => <NoRepoChip onPress={onChipPress} takeChip={(element) => { noRepoChip = element; }} />, { lifecycleHost: document.documentElement });
  return {
    root: (<div class="bs-root" />) as HTMLElement,
    topLeft,
    noRepoChip,
    notice: (<p class="bs-notice" role="status" hidden />) as HTMLElement,
    dockSlot: (<div class="bs-dock-slot" />) as HTMLElement,
    inspectorHost: (<div class="bs-inspector-host" />) as HTMLElement,
  };
}
