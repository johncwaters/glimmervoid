import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';

const startingProjectName = createSyncedSignal<string | null>(null);
let isMounted = false;

function StartingNote(props: { projectName: string | null }): JSX.Element {
  return (
    <Show when={props.projectName}>
      {(projectName) => (
        <div class="remote-view-notice" role="status">
          <EmptyState variant="centered" title={`Starting a session in ${projectName()}`} text="It opens here once it has started." />
        </div>
      )}
    </Show>
  );
}

export function showStartingNote(projectName: string | null): void {
  startingProjectName.update(projectName);
  if (isMounted || projectName === null) return;
  isMounted = true;
  const host = (<div />) as HTMLElement;
  document.body.append(host);
  mountIsland(host, () => <StartingNote projectName={startingProjectName.read()} />);
}
