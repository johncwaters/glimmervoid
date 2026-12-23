import { For, Match, Show, Switch, createSignal, createUniqueId, onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { onConnectionReturn } from '../connection-supervisor.ts';
import { ThemeMiniature } from './ThemeMiniature.tsx';
import type { PackCoverView, PatternCoverView } from './pack-cover-core.ts';
import { serverUrl } from '../server-url.ts';

interface PackCoverProps {
  cover: PackCoverView;
}

function PatternCover(props: { cover: PatternCoverView }): JSX.Element {
  const patternId = createUniqueId();
  return (
    <>
      <svg class="pack-cover-pattern" aria-hidden="true">
        <defs>
          <pattern id={patternId} width={props.cover.tileSize} height={props.cover.tileSize} patternUnits="userSpaceOnUse" patternTransform={`rotate(${props.cover.tilt})`}>
            <path d={props.cover.glyphPath} />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${patternId})`} />
      </svg>
      <span class="pack-cover-emblem">
        {props.cover.iconUrl === null
          ? <svg class="pack-cover-glyph" aria-hidden="true" viewBox="0 0 16 16"><path d={props.cover.glyphPath} /></svg>
          : <img class="pack-cover-glyph" src={serverUrl(props.cover.iconUrl ?? '')} alt="" decoding="async" referrerpolicy="no-referrer" />}
      </span>
    </>
  );
}

function ImageCover(props: { url: string; coverOnFailure: PatternCoverView }): JSX.Element {
  const [failedUrl, setFailedUrl] = createSignal<string | null>(null);
  const stopWatchingReturns = onConnectionReturn(() => setFailedUrl(null));
  onCleanup(stopWatchingReturns);
  return (
    <Show when={failedUrl() !== props.url} fallback={<PatternCover cover={props.coverOnFailure} />}>
      <img class="pack-cover-image" src={serverUrl(props.url)} alt="" decoding="async" onError={() => setFailedUrl(props.url)} />
    </Show>
  );
}

export function PackCover(props: PackCoverProps): JSX.Element {
  return (
    <span class="pack-cover" data-cover={props.cover.kind} aria-hidden="true">
      <Switch>
        <Match when={props.cover.kind === 'image' ? props.cover : null}>
          {(cover) => <ImageCover url={cover().url} coverOnFailure={cover().coverOnFailure} />}
        </Match>
        <Match when={props.cover.kind === 'themes' ? props.cover : null}>
          {(cover) => (
            <span class="pack-cover-themes">
              <For each={cover().swatches}>{(swatch) => <ThemeMiniature swatch={swatch} />}</For>
            </span>
          )}
        </Match>
        <Match when={props.cover.kind === 'pattern' ? props.cover : null}>
          {(cover) => <PatternCover cover={cover()} />}
        </Match>
      </Switch>
    </span>
  );
}
