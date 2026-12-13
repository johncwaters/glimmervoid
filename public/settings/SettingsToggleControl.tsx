import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { notificationsSupported } from '../notifications.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { playInterfaceSound } from '../interface-sound/interface-sound.ts';
import { Switch } from '../ui/Switch.tsx';
import { commitSetting } from './settings-save.ts';
import { storedValue } from './settings-panel-state.ts';
import { reassertOnRefresh } from './settings-field-sync.ts';
import { decideToggleChange } from './settings-view-core.ts';

export function SettingsToggleControl(props: { setting: SettingsSetting; version: () => number }): JSX.Element {
  const isUnsupported = props.setting.id === 'desktop-notifications' && !notificationsSupported();
  const isChecked = createMemo(() => {
    props.version();
    return !isUnsupported && storedValue(props.setting) === true;
  });
  let wrapper: HTMLDivElement | undefined;
  reassertOnRefresh(() => ({ version: props.version(), value: isChecked() }), (checked) => {
    const input = wrapper?.querySelector('input');
    if (input) input.checked = checked;
  });
  const changeToggle = (nextChecked: boolean): void => {
    const decision = decideToggleChange(props.setting, nextChecked);
    if (decision.kind === 'commit') {
      commitSetting(props.setting, decision.value);
      return;
    }
    const input = wrapper?.querySelector('input');
    if (input) input.checked = false;
    const turnOn = () => {
      playInterfaceSound('switchOn');
      commitSetting(props.setting, true);
    };
    openConfirmDialog({ title: decision.title, message: decision.message, confirmLabel: 'Turn on', danger: true, onConfirm: turnOn });
  };
  return (
    <div class="settings-view-toggle-wrap" ref={(element) => { wrapper = element; }}>
      <Switch labelledBy={props.setting.id} checked={isChecked()} disabled={isUnsupported} onChange={changeToggle} />
    </div>
  );
}
