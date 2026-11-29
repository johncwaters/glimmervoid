import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { createFieldDraft } from './settings-field-draft.ts';
import { syncFieldOnRefresh } from './settings-field-sync.ts';
import { storedValue } from './settings-panel-state.ts';
import { numberDraftOf, numberInputMetaOf } from './settings-view-core.ts';

interface SettingsNumberControlProps {
  setting: SettingsSetting;
  version: () => number;
  resetGeneration: () => number;
}

export function SettingsNumberControl(props: SettingsNumberControlProps): JSX.Element {
  const meta = numberInputMetaOf(props.setting);
  const draft = createFieldDraft(props.setting, 'number', () => numberDraftOf(storedValue(props.setting)));
  syncFieldOnRefresh(props.setting.id, props.version, props.resetGeneration, draft.syncFromStore);
  const input = (
    <TextInput
      type="number"
      labelledBy={props.setting.id}
      onInput={draft.markEdited}
      onKeyDown={draft.handleKeydown}
      ref={(element) => {
        element.step = meta.step;
        if (meta.min !== undefined) element.min = meta.min;
        if (meta.max !== undefined) element.max = meta.max;
        if (meta.unitLabel) element.setAttribute('aria-description', meta.unitLabel);
        draft.bindField(element);
      }}
    />
  );
  return (
    <Show when={meta.unitLabel} fallback={input}>
      {(unitLabel) => (
        <div class="settings-view-number">
          {input}
          <span class="settings-view-unit" aria-hidden="true">{unitLabel()}</span>
        </div>
      )}
    </Show>
  );
}
