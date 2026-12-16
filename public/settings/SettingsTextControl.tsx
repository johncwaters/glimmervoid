import { createMemo, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { createFieldDraft } from './settings-field-draft.ts';
import { syncFieldOnRefresh } from './settings-field-sync.ts';
import { settingsPayload, storedValue } from './settings-panel-state.ts';
import { textInputMetaOf } from './settings-view-core.ts';

interface SettingsTextControlProps {
  setting: SettingsSetting;
  version: () => number;
  resetGeneration: () => number;
}

export function SettingsTextControl(props: SettingsTextControlProps): JSX.Element {
  const meta = createMemo(() => {
    props.version();
    return textInputMetaOf(props.setting, storedValue(props.setting), settingsPayload);
  });
  const draft = createFieldDraft(props.setting, untrack(meta).inputType, () => textInputMetaOf(props.setting, storedValue(props.setting), settingsPayload).storedText);
  syncFieldOnRefresh(props.setting.id, props.version, props.resetGeneration, draft.syncFromStore);
  return (
    <TextInput
      type={meta().inputType}
      labelledBy={props.setting.id}
      placeholder={meta().placeholder}
      disabled={meta().isDisabled}
      onInput={draft.markEdited}
      onKeyDown={draft.handleKeydown}
      onBlur={draft.handleBlur}
      description={meta().ariaDescription}
      ref={draft.bindField}
    />
  );
}
