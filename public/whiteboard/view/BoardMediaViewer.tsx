import { boardMediaSavedName } from '#shared/contracts/whiteboard.ts';
import type { BoxMedia } from '#shared/contracts/whiteboard.ts';
import { mediaNamedUrlOf } from '../board-media-url.ts';
export function createPaneViewerPanel(panelClass: string, titleId: string): HTMLDivElement {
  const panel = (
    <div
      tabindex={-1}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
    />
  ) as HTMLDivElement;
  panel.className = panelClass;
  return panel;
}

export function createImageViewerStage(widthHandle: HTMLElement): { zoomStage: HTMLDivElement; mediaSheet: HTMLDivElement } {
  const mediaSheet = (<div class="wb-image-viewer-sheet" />) as HTMLDivElement;
  mediaSheet.append(widthHandle);
  const zoomStage = (<div class="wb-image-viewer-stage" />) as HTMLDivElement;
  zoomStage.append(mediaSheet);
  return { zoomStage, mediaSheet };
}

export function createViewerVideo(src: string): HTMLVideoElement {
  return (
    <video class="wb-image-viewer-video" src={src} controls playsinline autoplay>
      <track kind="captions" />
    </video>
  ) as HTMLVideoElement;
}

export function createViewerImage(src: string, alt: string): HTMLImageElement {
  const picture = (<img class="wb-image-viewer-picture" src={src} alt={alt} />) as HTMLImageElement;
  picture.draggable = false;
  return picture;
}

export function downloadBoardMedia(media: BoxMedia, boxTitle: string): void {
  const fileName = boardMediaSavedName(media, boxTitle);
  const download = document.adoptNode((<a href={mediaNamedUrlOf(media, boxTitle)} download={fileName}>{fileName}</a>) as HTMLAnchorElement);
  download.click();
}
