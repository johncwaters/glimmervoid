import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { queryTag } from '../dom-helpers.ts';
import { createLineIcon, HAND_ICON_PATH } from '../svg-dom.ts';
import { OutlineIconButton } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { isCameraViewOpen, toggleCameraView } from './CameraView.tsx';

export type CameraLightState = 'starting' | 'watching';

function CameraLight(props: { state: CameraLightState | null }): JSX.Element {
  return (
    <Show when={props.state}>
      <OutlineIconButton
        states={['idle', 'lit']}
        state={props.state === 'watching' ? 'lit' : 'idle'}
        label="Camera view"
        icon={createLineIcon(HAND_ICON_PATH, '1.4')}
        action="toggle-camera-view"
        ariaExpanded={isCameraViewOpen() ? 'true' : 'false'}
        onClick={toggleCameraView}
      />
    </Show>
  );
}

export function mountCameraLight(readState: () => CameraLightState | null): void {
  const host = document.createElement('div');
  host.className = 'camera-light-host';
  queryTag(document, '#rail-tools', 'div').prepend(host);
  mountIsland(host, () => <CameraLight state={readState()} />);
}
