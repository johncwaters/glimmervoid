import type { JSX } from '@solidjs/web';
import { queryTag } from '../dom-helpers.ts';
import { createLineIcon, HAND_ICON_PATH } from '../svg-dom.ts';
import { isCameraGesturesEnabled, onCameraGesturesEnabledChange, setCameraGesturesEnabled } from '../ui-prefs.ts';
import { OutlineIconButton } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';

const isEnabled = createSyncedSignal(isCameraGesturesEnabled());
const isWatching = createSyncedSignal(false);

function CameraLight(props: { isEnabled: boolean; isWatching: boolean }): JSX.Element {
  const state = () => {
    if (!props.isEnabled) return 'idle';
    return props.isWatching ? 'pressed' : 'lit';
  };
  return (
    <OutlineIconButton
      states={['idle', 'lit', 'pressed']}
      state={state()}
      label="Camera gestures"
      icon={createLineIcon(HAND_ICON_PATH, '1.4')}
      action="toggle-camera-gestures"
      onClick={() => setCameraGesturesEnabled(!isCameraGesturesEnabled())}
    />
  );
}

export function noteCameraWatching(watching: boolean): void {
  isWatching.update(watching);
}

export function mountCameraLight(): void {
  onCameraGesturesEnabledChange(() => isEnabled.update(isCameraGesturesEnabled()));
  const host = document.createElement('div');
  host.className = 'camera-light-host';
  queryTag(document, '#rail-tools', 'div').prepend(host);
  mountIsland(host, () => <CameraLight isEnabled={isEnabled.read()} isWatching={isWatching.read()} />);
}
