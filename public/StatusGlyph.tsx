import { For, Match, Switch } from 'solid-js';
import { render } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import type { StatusIcon } from '#shared/state-icons.ts';
import { STATUS_ICON_SHAPES } from '#shared/state-icons.ts';
import { mountIsland } from './ui/island.ts';

const disposeStackByContainer = new WeakMap<HTMLElement, () => void>();

export function StatusGlyph(props: { icon: StatusIcon }): JSX.Element {
  return (
    <span class="status-icon" data-icon={props.icon}>
      <For each={STATUS_ICON_SHAPES[props.icon]}>
        {(shape) => {
          const { class: animationClass, ...shapeAttributes } = shape.attributes;
          return (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class={animationClass}>
              <Switch>
                <Match when={shape.tag === 'circle'}>
                  <circle {...(shapeAttributes as JSX.CircleSVGAttributes<SVGCircleElement>)} />
                </Match>
                <Match when={shape.tag === 'rect'}>
                  <rect {...(shapeAttributes as JSX.RectSVGAttributes<SVGRectElement>)} />
                </Match>
                <Match when={shape.tag === 'path'}>
                  <path {...(shapeAttributes as JSX.PathSVGAttributes<SVGPathElement>)} />
                </Match>
              </Switch>
            </svg>
          );
        }}
      </For>
    </span>
  );
}

export function createStatusIconLayers(icon: StatusIcon): SVGSVGElement[] {
  const host = (<span />) as HTMLSpanElement;
  const dispose = render(() => <StatusGlyph icon={icon} />, host);
  const stack = host.firstElementChild;
  const layers = stack ? [...stack.children].filter((child): child is SVGSVGElement => child instanceof SVGSVGElement) : [];
  for (const layer of layers) layer.remove();
  dispose();
  return layers;
}

export function mountStatusIconStack(container: HTMLElement, icon: StatusIcon): void {
  disposeStackByContainer.get(container)?.();
  container.replaceChildren();
  const dispose = mountIsland(container, () => <StatusGlyph icon={icon} />);
  disposeStackByContainer.set(container, dispose);
}
