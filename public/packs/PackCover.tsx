import { For, Match, Switch, createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ThemeMiniature } from './ThemeMiniature.tsx';
import type { PackCoverView } from './pack-cover-core.ts';

interface PackCoverProps {
  cover: PackCoverView;
}

export function PackCover(props: PackCoverProps): JSX.Element {
  const patternId = createUniqueId();
  return (
    <span class="pack-cover" data-cover={props.cover.kind} aria-hidden="true">
      <Switch>
        <Match when={props.cover.kind === 'image' ? props.cover : null}>
          {(cover) => <img class="pack-cover-image" src={cover().url} alt="" decoding="async" />}
        </Match>
        <Match when={props.cover.kind === 'themes' ? props.cover : null}>
          {(cover) => (
            <span class="pack-cover-themes">
              <For each={cover().swatches}>{(swatch) => <ThemeMiniature swatch={swatch} />}</For>
            </span>
          )}
        </Match>
        <Match when={props.cover.kind === 'pattern' ? props.cover : null}>
          {(cover) => (
            <>
              <svg class="pack-cover-pattern" aria-hidden="true">
                <defs>
                  <pattern id={patternId} width={cover().tileSize} height={cover().tileSize} patternUnits="userSpaceOnUse" patternTransform={`rotate(${cover().tilt})`}>
                    <path d={cover().glyphPath} />
                  </pattern>
                </defs>
                <rect width="100%" height="100%" fill={`url(#${patternId})`} />
              </svg>
              <span class="pack-cover-emblem">
                {cover().iconUrl === null
                  ? <svg class="pack-cover-glyph" aria-hidden="true" viewBox="0 0 16 16"><path d={cover().glyphPath} /></svg>
                  : <img class="pack-cover-glyph" src={cover().iconUrl ?? ''} alt="" decoding="async" referrerpolicy="no-referrer" />}
              </span>
            </>
          )}
        </Match>
      </Switch>
    </span>
  );
}
