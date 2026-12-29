import type { JSX } from '@solidjs/web';
import { For } from 'solid-js';
import { textRunsOf } from './display-pane-core.ts';

export function LinkedText(props: { text: string }): JSX.Element {
  return (
    <For each={textRunsOf(props.text)}>
      {(run) => (run.kind === 'link' ? <a class="display-link" href={run.href} target="_blank" rel="noopener noreferrer">{run.text}</a> : run.text)}
    </For>
  );
}
