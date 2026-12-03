import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createLineIcon } from '../svg-dom.ts';
import type { CardPreview } from './packs-catalog-core.ts';

interface PackCardPreviewProps {
  preview: CardPreview;
}

export function PackCardPreview(props: PackCardPreviewProps): JSX.Element {
  return (
    <div class="packs-preview" aria-hidden="true">
      <Show when={props.preview.imageUrl}>
        {(imageUrl) => <img class="packs-preview-image" src={imageUrl()} alt="" />}
      </Show>
      <Show when={props.preview.swatches}>
        {(swatches) => (
          <span class="packs-preview-swatches">
            <For each={swatches()}>
              {(swatch) => (
                <span class="packs-swatch" ref={(element) => { element.style.background = swatch.background; }}>
                  <For each={swatch.lines}>
                    {(line) => (
                      <span
                        class="packs-swatch-line"
                        ref={(element) => {
                          element.style.background = line.color;
                          element.style.width = line.width;
                        }}
                      />
                    )}
                  </For>
                </span>
              )}
            </For>
          </span>
        )}
      </Show>
      <Show when={props.preview.iconUrl}>
        {(iconUrl) => (
          <span class="packs-preview-glyph">
            <img class="packs-preview-icon" src={iconUrl()} alt="" decoding="async" referrerpolicy="no-referrer" />
          </span>
        )}
      </Show>
      <Show when={props.preview.glyphPath}>
        {(glyphPath) => <span class="packs-preview-glyph">{createLineIcon(glyphPath(), '1.5')}</span>}
      </Show>
    </div>
  );
}
