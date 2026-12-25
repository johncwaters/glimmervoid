import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';
import { DISPLAY_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { hasHiddenDisplay, showDisplayView } from './shown-display.ts';

function DisplayReopenButton(props: { sessionId: string | null }): JSX.Element {
  const hiddenDisplaySessionId = () => (props.sessionId !== null && hasHiddenDisplay(props.sessionId) ? props.sessionId : null);
  return (
    <Show when={hiddenDisplaySessionId()}>
      {(sessionId) => <Button variant="icon" size="small" label="Show display" icon={createLineIcon(DISPLAY_ICON_PATH, '1.5')} action="show-session-display" onClick={() => showDisplayView(sessionId(), 'last')} />}
    </Show>
  );
}

export function mountDisplayReopenButton(host: HTMLElement, readSessionId: () => string | null): void {
  mountIsland(host, () => <DisplayReopenButton sessionId={readSessionId()} />);
}
