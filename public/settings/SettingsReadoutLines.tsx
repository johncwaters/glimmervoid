import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';

export function SettingsReadoutLines(props: { title: string; lines: readonly string[] }): JSX.Element {
  return (
    <>
      <div class="settings-section-title">{props.title}</div>
      <For each={props.lines}>{(line) => <div class="settings-readonly">{line}</div>}</For>
    </>
  );
}
