import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';

export function UsageSectionHeading(props: { title: string; note?: string }): JSX.Element {
  return (
    <h2 class="usage-section-heading">
      <span class="usage-eyebrow">{props.title}</span>
      <Show when={props.note}>{(note) => <span class="usage-section-note">{note()}</span>}</Show>
    </h2>
  );
}
