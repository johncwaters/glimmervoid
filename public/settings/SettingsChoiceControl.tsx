import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { Segmented } from '../ui/Segmented.tsx';
import { Select } from '../ui/Select.tsx';
import { commitSetting } from './settings-save.ts';
import { settingById, storedValue } from './settings-panel-state.ts';
import { reassertOnRefresh } from './settings-field-sync.ts';
import { choicePresentation } from './settings-view-core.ts';

export function SettingsChoiceControl(props: { setting: SettingsSetting; version: () => number }): JSX.Element {
  const chosenValue = createMemo(() => {
    props.version();
    return String(storedValue(props.setting));
  });
  const shownSetting = createMemo(() => {
    props.version();
    return settingById(props.setting.id) ?? props.setting;
  });
  const options = () => shownSetting().options ?? [];
  reassertOnRefresh(() => ({ version: props.version(), value: chosenValue() }), (value) => {
    const select = document.querySelector<HTMLSelectElement>(`select[aria-labelledby="${CSS.escape(props.setting.id)}"]`);
    if (select && Array.from(select.options).some((option) => option.value === value)) select.value = value;
  });
  return (
    <Show
      when={choicePresentation(shownSetting()) === 'segmented'}
      fallback={<Select options={options()} value={chosenValue()} missingValue="blank" labelledBy={props.setting.id} onChange={(value) => commitSetting(props.setting, value)} />}
    >
      <Segmented labelledBy={props.setting.id} options={options()} value={chosenValue()} width="fill" onChange={(value) => commitSetting(props.setting, value)} />
    </Show>
  );
}
