import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ModelPickerOption } from './model-picker-core.ts';

export function ModelOptionContent(props: { option: ModelPickerOption }): JSX.Element {
  return (
    <>
      <span class="add-session-row-name">{props.option.label}</span>
      <Show when={props.option.kind === 'model' ? props.option.meta : null}>
        {(meta) => <span class="add-session-row-meta">{meta()}</span>}
      </Show>
      <Show when={props.option.kind === 'typed'}>
        <span class="add-session-row-chevron" />
      </Show>
    </>
  );
}
