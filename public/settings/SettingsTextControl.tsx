import { For, Show, createMemo, untrack } from 'solid-js';
import { Portal } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { createFieldDraft } from './settings-field-draft.ts';
import { syncFieldOnRefresh } from './settings-field-sync.ts';
import { settingsPayload, storedValue, storedValues } from './settings-panel-state.ts';
import { textInputMetaOf } from './settings-view-core.ts';
import { readTeamReviewEnvironment, teamReviewSuggestions } from './team-review-settings-core.ts';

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
  const suggestions = createMemo(() => {
    props.version();
    const source = props.setting.suggestionsFrom;
    return source ? teamReviewSuggestions(source, readTeamReviewEnvironment(settingsPayload.teamReviewEnvironment), storedValues) : [];
  });
  const mountMeta = untrack(meta);
  const draft = createFieldDraft(props.setting, mountMeta.inputType, () => textInputMetaOf(props.setting, storedValue(props.setting), settingsPayload).storedText);
  syncFieldOnRefresh(props.setting.id, props.version, props.resetGeneration, draft.syncFromStore);
  return (
    <>
      <TextInput
        type={meta().inputType}
        labelledBy={props.setting.id}
        placeholder={meta().placeholder}
        disabled={meta().isDisabled}
        onInput={draft.markEdited}
        onKeyDown={draft.handleKeydown}
        ref={(element) => {
          draft.bindField(element);
          if (mountMeta.ariaDescription) element.setAttribute('aria-description', mountMeta.ariaDescription);
          if (mountMeta.listId) element.setAttribute('list', mountMeta.listId);
        }}
      />
      <Show when={meta().listId}>
        {(listId) => (
          <Portal>
            <datalist id={listId()}>
              <For each={suggestions()}>{(suggestion) => <option value={suggestion.value} label={suggestion.label} />}</For>
            </datalist>
          </Portal>
        )}
      </Show>
    </>
  );
}
