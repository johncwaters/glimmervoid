import type { JSX } from '@solidjs/web';

const KEY_GLYPH_PATH = 'M7.5 8.5a3 3 0 1 1 2-2l4 4v2h-2v-1h-1v-1h-1z';

export function KeyGlyph(props: { size: number }): JSX.Element {
  return (
    <svg class="vault-key-glyph" width={props.size} height={props.size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <path d={KEY_GLYPH_PATH} />
    </svg>
  );
}
