import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { BRAND_MARK_BRACKETS, BRAND_MARK_LIGHT, BRAND_MARK_VIEWBOX } from '#shared/brand-mark.ts';
import type { BrandMarkSide } from '#shared/brand-mark.ts';

export function FirstRunMark(props: { class: string; clampedSides: readonly BrandMarkSide[] }): JSX.Element {
  return (
    <span class={props.class}>
      <svg viewBox={BRAND_MARK_VIEWBOX} aria-hidden="true">
        <path class="lock-mark-halo" d={BRAND_MARK_LIGHT} />
        <g class="lock-mark-dial">
          <For each={BRAND_MARK_BRACKETS}>
            {(bracket) => <path class="lock-mark-bracket" data-side={bracket.side} data-clamped={props.clampedSides.includes(bracket.side) ? '' : undefined} d={bracket.d} />}
          </For>
        </g>
        <path class="lock-mark-light" d={BRAND_MARK_LIGHT} />
      </svg>
    </span>
  );
}
