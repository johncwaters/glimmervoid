import type { JSX } from '@solidjs/web';
import { For } from 'solid-js';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { HOME_SERVER } from '../server-url.ts';
import { useDisplayPicker } from './DisplayElementPickerBar.tsx';
import { PictureFrame } from './PictureFrame.tsx';
import { GALLERY_PICTURE_MAX_HEIGHT } from './display-pane-core.ts';

type ImageElement = Extract<DisplayElement, { type: 'image' }>;

export function PictureView(props: { element: ImageElement; maxHeight: number }): JSX.Element {
  const picker = useDisplayPicker();
  return <For each={[props.element.asset]}>{() => <PictureFrame element={props.element} server={picker?.server() ?? HOME_SERVER} maxHeight={props.maxHeight} />}</For>;
}

export function GalleryView(props: { pictures: readonly ImageElement[] }): JSX.Element {
  return (
    <div class="display-gallery">
      <For each={props.pictures}>
        {(picture) => (
          <figure class="display-gallery-item">
            <PictureView element={picture} maxHeight={GALLERY_PICTURE_MAX_HEIGHT} />
            <figcaption class="display-gallery-caption">{picture.alt}</figcaption>
          </figure>
        )}
      </For>
    </div>
  );
}
