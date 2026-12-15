import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { isCameraViewEnabled, onCameraViewEnabledChange } from '../ui-prefs.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { queryTag } from '../dom-helpers.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { cameraViewOf, FINGER_NAMES, LOG_HEADER, logLineOf } from './camera-view-core.ts';
import type { CameraViewState } from './camera-view-core.ts';
import type { GestureState } from './gesture-core.ts';
import type { HandReading } from './gesture-types.ts';
import { PINCH_CLOSED_GAP, PINCH_OPEN_GAP } from './hand-shape-core.ts';

const KEPT_LOG_LINES = 200;
const PINCHING_TIPS = [4, 8];
const GAP_TRACK_WIDTH = 100;

const isOpen = createSyncedSignal(isCameraViewEnabled());
const cameraStream = createSyncedSignal<MediaStream | null>(null);
const view = createSyncedSignal<CameraViewState | null>(null);
let logLines: readonly string[] = [];

function GapTrack(props: { gap: number | null }): JSX.Element {
  return (
    <svg class="camera-view-gap" viewBox={`0 0 ${GAP_TRACK_WIDTH} 10`} preserveAspectRatio="none" aria-hidden="true">
      <rect class="camera-view-gap-closed" width={PINCH_CLOSED_GAP * GAP_TRACK_WIDTH} height="10" />
      <rect class="camera-view-gap-open" x={PINCH_OPEN_GAP * GAP_TRACK_WIDTH} width={(1 - PINCH_OPEN_GAP) * GAP_TRACK_WIDTH} height="10" />
      <Show when={props.gap !== null}>
        <rect class="camera-view-gap-now" x={Math.min(props.gap ?? 0, 0.98) * GAP_TRACK_WIDTH} width="2" height="10" />
      </Show>
    </svg>
  );
}

function CameraPicture(props: { stream: MediaStream; view: CameraViewState | null }): JSX.Element {
  return (
    <div class="camera-view-picture">
      <video ref={(element) => { element.srcObject = props.stream; }} muted autoplay playsinline />
      <Show when={props.view}>
        {(shown) => (
          <svg viewBox={`0 0 ${shown().frameWidth} ${shown().frameHeight}`} aria-hidden="true">
            <For each={shown().otherHandPoints} keyed={false}>
              {(point) => <circle class="camera-view-point" data-other-hand="" cx={point().x} cy={point().y} r={shown().frameHeight / 90} />}
            </For>
            <For each={shown().points} keyed={false}>
              {(point, index) => <circle class="camera-view-point" data-tip={PINCHING_TIPS.includes(index) ? '' : undefined} cx={point().x} cy={point().y} r={shown().frameHeight / 90} />}
            </For>
          </svg>
        )}
      </Show>
    </div>
  );
}

function CameraView(): JSX.Element {
  return (
    <Show when={isOpen.read() && cameraStream.read()} keyed>
      {(stream) => (
        <section class="camera-view" aria-label="Camera view">
          <CameraPicture stream={stream} view={view.read()} />
          <div class="camera-view-sign">{view.read()?.sign}</div>
          <div class="camera-view-step">{view.read()?.step}</div>
          <div class="camera-view-tips">
            <span>Touching</span>
            <GapTrack gap={view.read()?.fingertipGap ?? null} />
            <span>Apart</span>
          </div>
          <dl class="camera-view-fingers">
            <For each={FINGER_NAMES}>
              {(name, index) => <div><dt>{name}</dt><dd>{view.read()?.fingerBends[index()]}</dd></div>}
            </For>
          </dl>
          <CopyButton label="Copy log" size="small" text={() => [navigator.userAgent, LOG_HEADER, ...logLines].join('\n')} />
        </section>
      )}
    </Show>
  );
}

export function showCameraStream(stream: MediaStream | null): void {
  cameraStream.update(stream);
  view.update(null);
}

export function noteReading(gesture: GestureState, reading: HandReading, isBlocked: boolean): void {
  if (reading.hand || !logLines.at(-1)?.includes('| no hand |')) logLines = [...logLines.slice(1 - KEPT_LOG_LINES), logLineOf(gesture, reading, isBlocked)];
  if (isOpen.peek()) view.update(cameraViewOf(gesture, reading, isBlocked));
}

export function mountCameraView(): void {
  onCameraViewEnabledChange(() => isOpen.update(isCameraViewEnabled()));
  const host = document.createElement('div');
  host.className = 'camera-view-dock';
  queryTag(document, '#rail-gestures', 'div').prepend(host);
  mountIsland(host, () => <CameraView />);
}
