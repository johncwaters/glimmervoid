import { createEffect, createSignal, onSettled } from 'solid-js';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface MediaViewerHeaderActions {
  onDownload: () => void;
  onClose: () => void;
}

interface MediaViewerHeaderHandle {
  showTitle: (title: string) => void;
  showDownload: (isDownloadShown: boolean) => void;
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

export function mountFullScreenButton(host: HTMLElement, target: HTMLElement, size?: 'small'): void {
  mountIsland(host, () => renderFullScreenButton(target, size));
}

export function mountMediaViewerHeader(viewerPanel: HTMLElement, titleId: string, actions: MediaViewerHeaderActions): MediaViewerHeaderHandle {
  const handle: MediaViewerHeaderHandle = { showTitle: () => {}, showDownload: () => {} };
  mountIsland(viewerPanel, () => {
    const [title, setTitle] = createSignal('');
    const [isDownloadShown, setDownloadShown] = createSignal(false);
    handle.showTitle = setTitle;
    handle.showDownload = setDownloadShown;
    return (
      <div class="wb-image-viewer-header">
        <h3 class="dialog-title" id={titleId}>{title()}</h3>
        <Button variant="secondary" label="Download" hidden={!isDownloadShown()} onClick={actions.onDownload} />
        {renderFullScreenButton(viewerPanel)}
        <Button variant="secondary" label="Close" onClick={actions.onClose} />
      </div>
    );
  });
  return handle;
}
