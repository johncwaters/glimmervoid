import { createEffect, createSignal, onSettled } from 'solid-js';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface MediaViewerHeaderActions {
  onDownload: () => void;
  onClose: () => void;
}

export interface MediaViewerHeaderHandle {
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

export function mountMediaViewerHeader(viewerPanel: HTMLElement, titleId: string, actions: MediaViewerHeaderActions): MediaViewerHeaderHandle {
  const handle: MediaViewerHeaderHandle = { showTitle: () => {}, showDownload: () => {} };
  mountIsland(viewerPanel, () => {
    const [title, setTitle] = createSignal('');
    const [isDownloadShown, setDownloadShown] = createSignal(false);
    const [isFullScreen, setFullScreen] = createSignal(false);
    handle.showTitle = setTitle;
    handle.showDownload = setDownloadShown;
    onSettled(() => {
      const followFullScreen = () => setFullScreen(document.fullscreenElement === viewerPanel);
      document.addEventListener('fullscreenchange', followFullScreen);
      return () => document.removeEventListener('fullscreenchange', followFullScreen);
    });
    let fullScreenButton: HTMLButtonElement | undefined;
    createEffect(isFullScreen, (isPressed) => fullScreenButton?.setAttribute('aria-pressed', String(isPressed)));
    return (
      <div class="wb-image-viewer-header">
        <h3 class="dialog-title" id={titleId}>{title()}</h3>
        <Button variant="secondary" label="Download" hidden={!isDownloadShown()} onClick={actions.onDownload} />
        <Button variant="secondary" label="Full screen" hidden={!document.fullscreenEnabled} ref={(element) => { fullScreenButton = element; }} onClick={() => toggleFullScreen(viewerPanel)} />
        <Button variant="secondary" label="Close" onClick={actions.onClose} />
      </div>
    );
  });
  return handle;
}
