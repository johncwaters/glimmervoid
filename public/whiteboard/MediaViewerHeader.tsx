import { Show, createEffect, createSignal, onSettled } from 'solid-js';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface MediaViewerHeaderActions {
  onDownload: () => void;
  onClose: () => void;
  onSave?: () => void;
}

type SaveControlState = 'hidden' | 'disabled' | 'enabled';

interface MediaViewerHeaderHandle {
  showTitle: (title: string) => void;
  showDownload: (isDownloadShown: boolean) => void;
  showStatus: (text: string) => void;
  showSave: (state: SaveControlState) => void;
}

function toggleFullScreen(viewerPanel: HTMLElement): void {
  if (document.fullscreenElement === viewerPanel) {
    void document.exitFullscreen();
    return;
  }
  viewerPanel.requestFullscreen().catch(() => undefined);
}

function renderFullScreenButton(target: HTMLElement, size?: 'small') {
  const [isFullScreen, setFullScreen] = createSignal(false);
  onSettled(() => {
    const followFullScreen = () => setFullScreen(document.fullscreenElement === target);
    document.addEventListener('fullscreenchange', followFullScreen);
    return () => document.removeEventListener('fullscreenchange', followFullScreen);
  });
  let fullScreenButton: HTMLButtonElement | undefined;
  createEffect(isFullScreen, (isPressed) => fullScreenButton?.setAttribute('aria-pressed', String(isPressed)));
  return (
    <Button
      variant="secondary"
      size={size}
      label="Full screen"
      hidden={!document.fullscreenEnabled}
      ref={(element) => { fullScreenButton = element; }}
      onClick={() => toggleFullScreen(target)}
    />
  );
}

const disposeByPanel = new WeakMap<HTMLElement, () => void>();

function rememberPanelDisposer(panel: HTMLElement, dispose: () => void): void {
  const previous = disposeByPanel.get(panel);
  disposeByPanel.set(panel, () => {
    previous?.();
    dispose();
  });
}

export function disposeMediaViewerIslands(panel: HTMLElement): void {
  const dispose = disposeByPanel.get(panel);
  disposeByPanel.delete(panel);
  dispose?.();
}

export function mountFullScreenButton(host: HTMLElement, target: HTMLElement, size?: 'small'): void {
  rememberPanelDisposer(target, mountIsland(host, () => renderFullScreenButton(target, size), { lifecycleHost: document.body }));
}

export function mountMediaViewerHeader(viewerPanel: HTMLElement, titleId: string, actions: MediaViewerHeaderActions): MediaViewerHeaderHandle {
  const handle: MediaViewerHeaderHandle = { showTitle: () => {}, showDownload: () => {}, showStatus: () => {}, showSave: () => {} };
  const hasSaveAction = Boolean(actions.onSave);
  rememberPanelDisposer(viewerPanel, mountIsland(viewerPanel, () => {
    const [title, setTitle] = createSignal('');
    const [isDownloadShown, setDownloadShown] = createSignal(false);
    const [statusText, setStatusText] = createSignal('');
    const [saveState, setSaveState] = createSignal<SaveControlState>('hidden');
    handle.showTitle = setTitle;
    handle.showDownload = setDownloadShown;
    handle.showStatus = setStatusText;
    handle.showSave = setSaveState;
    return (
      <div class="wb-image-viewer-header">
        <h3 class="dialog-title" id={titleId}>{title()}</h3>
        <Show when={hasSaveAction}>
          <span class="wb-sheet-editor-status" role="status">{statusText()}</span>
          <Button variant="primary" label="Save" action="save-sheet" hidden={saveState() === 'hidden'} disabled={saveState() !== 'enabled'} onClick={() => actions.onSave?.()} />
        </Show>
        <Button variant="secondary" label="Download" hidden={!isDownloadShown()} onClick={actions.onDownload} />
        {renderFullScreenButton(viewerPanel)}
        <Button variant="secondary" label="Close" onClick={actions.onClose} />
      </div>
    );
  }, { lifecycleHost: document.body }));
  return handle;
}
