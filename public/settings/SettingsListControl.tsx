import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { TextArea } from '../ui/TextInput.tsx';
import { attachFieldDraft } from './settings-field-draft.ts';
import { syncFieldOnRefresh } from './settings-field-sync.ts';
import { storedValue } from './settings-panel-state.ts';
import { listHintTextOf, listValue } from './settings-view-core.ts';

interface SettingsListControlProps {
  setting: SettingsSetting;
  version: () => number;
  resetGeneration: () => number;
}

export function SettingsListControl(props: SettingsListControlProps): JSX.Element {
  const storedEntries = createMemo(() => {
    props.version();
    return listValue(storedValue(props.setting));
  });
  let syncDraft = (_isReset: boolean): void => {};
  syncFieldOnRefresh(props.setting.id, props.version, props.resetGeneration, (isReset) => syncDraft(isReset));
  return (
    <div class="settings-view-list">
      <TextArea
        placeholder={props.setting.listPlaceholder ?? ''}
        labelledBy={props.setting.id}
        spellcheck={false}
        ref={(element) => {
          const binding = attachFieldDraft(element, props.setting, 'list', () => listValue(storedValue(props.setting)).join('\n'));
          syncDraft = (isReset) => binding.syncFromStore(isReset);
        }}
      />
      <span class="settings-view-list-hint">{listHintTextOf(props.setting, storedEntries())}</span>
    </div>
  );
}
