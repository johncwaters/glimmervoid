import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { renderReadout } from './SettingsReadout.tsx';
import { SettingsAgentVisibilityControl } from './SettingsAgentVisibilityControl.tsx';
import { SettingsChoiceControl } from './SettingsChoiceControl.tsx';
import { SettingsListControl } from './SettingsListControl.tsx';
import { SettingsNumberControl } from './SettingsNumberControl.tsx';
import { SettingsShortcutKeyControl } from './SettingsShortcutKeyControl.tsx';
import { SettingsTextControl } from './SettingsTextControl.tsx';
import { SettingsToggleControl } from './SettingsToggleControl.tsx';
import { controlKindOf } from './settings-view-core.ts';

interface SettingsControlProps {
  setting: SettingsSetting;
  version: () => number;
  rebuild: () => number;
  resetGeneration: () => number;
}

function SettingsReadoutHost(props: { setting: SettingsSetting; rebuild: () => number }): JSX.Element {
  const readout = createMemo(() => {
    props.rebuild();
    return renderReadout(props.setting);
  });
  return <>{readout()}</>;
}

export function SettingsControl(props: SettingsControlProps): JSX.Element {
  switch (controlKindOf(props.setting)) {
    case 'readonly':
      return <SettingsReadoutHost setting={props.setting} rebuild={props.rebuild} />;
    case 'toggle':
      return <SettingsToggleControl setting={props.setting} version={props.version} />;
    case 'number':
      return <SettingsNumberControl setting={props.setting} version={props.version} resetGeneration={props.resetGeneration} />;
    case 'segmented':
    case 'select':
      return <SettingsChoiceControl setting={props.setting} version={props.version} />;
    case 'list':
      return <SettingsListControl setting={props.setting} version={props.version} resetGeneration={props.resetGeneration} />;
    case 'shortcut-key':
      return <SettingsShortcutKeyControl setting={props.setting} version={props.version} />;
    case 'agent-visibility':
      return <SettingsAgentVisibilityControl setting={props.setting} version={props.version} />;
    case 'password':
    case 'text':
      return <SettingsTextControl setting={props.setting} version={props.version} resetGeneration={props.resetGeneration} />;
  }
}
