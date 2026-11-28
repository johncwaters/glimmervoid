import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { Button } from '../ui/Button.tsx';
import { commitSetting } from './settings-save.ts';
import { resetConfirmationOf, resetValueOf } from './settings-view-core.ts';

interface SettingsControlFootProps {
  setting: SettingsSetting;
  isIdle: boolean;
  canReset: boolean;
  saveStatusText: string;
  saveStatusTone: string | undefined;
}

function resetSetting(setting: SettingsSetting): void {
  const value = resetValueOf(setting);
  const confirmation = resetConfirmationOf(setting);
  if (confirmation === null) {
    commitSetting(setting, value);
    return;
  }
  openConfirmDialog({ title: setting.title, message: confirmation, confirmLabel: 'Reset', danger: true, onConfirm: () => commitSetting(setting, value) });
}

export function SettingsControlFoot(props: SettingsControlFootProps): JSX.Element {
  return (
    <div class="settings-view-control-foot" data-idle={props.isIdle ? '' : undefined}>
      <span class="settings-view-save-status" role="status" data-tone={props.saveStatusTone}>{props.saveStatusText}</span>
      <Button variant="quiet" size="small" label="Reset" action="reset-setting" hidden={!props.canReset} onClick={() => resetSetting(props.setting)} />
    </div>
  );
}
