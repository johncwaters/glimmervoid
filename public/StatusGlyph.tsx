import { For, Match, Switch } from 'solid-js';
import { render } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import type { StatusIcon } from '#shared/state-icons.ts';
import { STATUS_ICON_SHAPES } from '#shared/state-icons.ts';

const templateByIcon = new Map<StatusIcon, HTMLSpanElement>();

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

function buildStatusGlyphTemplate(icon: StatusIcon): HTMLSpanElement {
  const host = (<span />) as HTMLSpanElement;
  const dispose = render(() => <StatusGlyph icon={icon} />, host);
  const stack = host.firstElementChild;
  if (!(stack instanceof HTMLSpanElement)) {
    dispose();
    const fallback = (<span class="status-icon" />) as HTMLSpanElement;
    fallback.dataset.icon = icon;
    return fallback;
  }
  stack.remove();
  dispose();
  return stack;
}

if (typeof document !== 'undefined') {
  for (const icon of Object.keys(STATUS_ICON_SHAPES) as StatusIcon[]) {
    templateByIcon.set(icon, buildStatusGlyphTemplate(icon));
  }
}

function cloneStatusGlyph(icon: StatusIcon): HTMLSpanElement {
  const existing = templateByIcon.get(icon);
  if (existing) return existing.cloneNode(true) as HTMLSpanElement;
  const created = buildStatusGlyphTemplate(icon);
  templateByIcon.set(icon, created);
  return created.cloneNode(true) as HTMLSpanElement;
}

export function createStatusIconLayers(icon: StatusIcon): SVGSVGElement[] {
  const stack = cloneStatusGlyph(icon);
  return [...stack.children].filter((child): child is SVGSVGElement => child instanceof SVGSVGElement);
}

export function mountStatusIconStack(container: HTMLElement, icon: StatusIcon): void {
  container.replaceChildren(cloneStatusGlyph(icon));
}
