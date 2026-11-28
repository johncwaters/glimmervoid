import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { attachFieldDraft } from './settings-field-draft.ts';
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
  let syncDraft = (_isReset: boolean): void => {};
  syncFieldOnRefresh(props.setting.id, props.version, props.resetGeneration, (isReset) => syncDraft(isReset));
  const input = (
    <TextInput
      type="number"
      labelledBy={props.setting.id}
      ref={(element) => {
        element.step = meta.step;
        if (meta.min !== undefined) element.min = meta.min;
        if (meta.max !== undefined) element.max = meta.max;
        if (meta.unitLabel) element.setAttribute('aria-description', meta.unitLabel);
        const binding = attachFieldDraft(element, props.setting, 'number', () => numberDraftOf(storedValue(props.setting)));
        syncDraft = (isReset) => binding.syncFromStore(isReset);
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
