import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { modelBurnRateTextOf } from './model-burn-rate.ts';
import type { ModelPickerOption } from './model-picker-core.ts';

function optionMetaOf(option: ModelPickerOption): string | null {
  if (option.kind !== 'model') return null;
  const rateText = modelBurnRateTextOf(option.modelId);
  if (option.meta !== null && rateText !== null) return `${option.meta} | ${rateText}`;
  return rateText ?? option.meta;
}

export function ModelOptionContent(props: { option: ModelPickerOption }): JSX.Element {
  return (
    <>
      <span class="add-session-row-name">{props.option.label}</span>
      <Show when={optionMetaOf(props.option)}>
        {(meta) => <span class="add-session-row-meta">{meta()}</span>}
      </Show>
      <Show when={props.option.kind === 'typed'}>
        <span class="add-session-row-chevron" />
      </Show>
    </>
  );
}
