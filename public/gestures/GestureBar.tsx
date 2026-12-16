import { For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button, OutlineIconButton } from '../ui/Button.tsx';
import { Keycap } from '../ui/Keycap.tsx';
import { queryTag } from '../dom-helpers.ts';
import { createLineIcon, CAMERA_ICON_PATH } from '../svg-dom.ts';
import { isCameraViewEnabled, setCameraViewEnabled } from '../ui-prefs.ts';
import { mountIsland } from '../ui/island.ts';
import { CameraPreview, isCameraPreviewOpen } from './CameraView.tsx';
import type { GestureBarDetail, GestureBarView } from './gesture-bar-core.ts';

function GestureBarDetailCard(props: { detail: GestureBarDetail; onDownload: () => void }): JSX.Element {
  return (
    <div class="gesture-bar-detail" role="status" data-trouble={props.detail.isTrouble ? '' : undefined}>
      <Show when={props.detail.asked}><div class="gesture-bar-asked">{props.detail.asked}</div></Show>
      <Show when={props.detail.transcript}><div class="gesture-bar-transcript"><span>{props.detail.transcript}</span></div></Show>
      <Show when={props.detail.notice}><div class="gesture-bar-notice">{props.detail.notice}</div></Show>
      <Show when={props.detail.download}>
        {(download) => <Button variant="primary" size="small" label="Download" class="gesture-bar-download" disabled={download() === 'running'} onClick={() => props.onDownload()} />}
      </Show>
      <Show when={props.detail.hints.length > 0}>
        <div class="gesture-bar-hints">
          <For each={props.detail.hints} keyed={false}>
            {(hint) => (
              <span class="gesture-bar-hint">
                <Keycap text={hint().pose} tone={hint().isHeld ? 'accent' : undefined} />
                <span>{hint().action}</span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function GestureBar(props: { view: GestureBarView | null; onDownload: () => void }): JSX.Element {
  return (
    <Show when={props.view}>
      {(view) => (
        <div class="gesture-bar" data-trouble={view().detail?.isTrouble ? '' : undefined}>
          <Show when={view().detail}>
            {(detail) => <GestureBarDetailCard detail={detail()} onDownload={props.onDownload} />}
          </Show>
          <CameraPreview />
          <div class="gesture-bar-row">
            <span class="gesture-bar-light" aria-hidden="true">
              <Show when={view().light?.pose} keyed>
                {(pose) => <span ref={(element) => element.style.setProperty('--fill-duration', `${untrack(() => view().light?.fillMs ?? 0)}ms`)} class="gesture-bar-light-fill" data-pose={pose} />}
              </Show>
            </span>
            <span class="gesture-bar-status" role="status">{view().status}</span>
            <OutlineIconButton
              states={['idle', 'pressed']}
              state={isCameraPreviewOpen() ? 'pressed' : 'idle'}
              label="Camera preview"
              size="small"
              icon={createLineIcon(CAMERA_ICON_PATH, '1.4')}
              action="toggle-camera-preview"
              onClick={() => setCameraViewEnabled(!isCameraViewEnabled())}
            />
          </div>
        </div>
      )}
    </Show>
  );
}

export function mountGestureBar(readView: () => GestureBarView | null, onDownload: () => void): void {
  const host = document.createElement('div');
  host.className = 'gesture-bar-dock';
  queryTag(document, '#rail-gestures', 'div').append(host);
  mountIsland(host, () => <GestureBar view={readView()} onDownload={onDownload} />);
}
