import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { openRemoteSetupDialog } from '../dialogs.ts';
import { el } from '../dom-helpers.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { SettingsAccounts } from './SettingsAccounts.tsx';
import { SettingsLaneAccounts } from './SettingsLaneAccounts.tsx';
import { SettingsPairPhone } from './SettingsPairPhone.tsx';
import { SettingsReadoutLines } from './SettingsReadoutLines.tsx';
import { SettingsSpeechEngine } from './SettingsSpeechEngine.tsx';
import { SettingsServerPower } from './SettingsServerPower.tsx';
import { SettingsUpdateStatus } from './SettingsUpdateStatus.tsx';
import { SettingsWorkflowRules } from './SettingsWorkflowRules.tsx';
import { settingsPayload } from './settings-panel-state.ts';
import { READOUT_HOST_CLASS_BY_KIND, customAgentLinesOf, readoutKindOf } from './settings-view-core.ts';

function readoutContentOf(kind: ReturnType<typeof readoutKindOf>): JSX.Element {
  switch (kind) {
    case 'server-power':
      return <SettingsServerPower />;
    case 'agent-accounts':
      return <SettingsAccounts />;
    case 'lane-accounts':
      return <SettingsLaneAccounts />;
    case 'pair-phone':
      return <SettingsPairPhone />;
    case 'remote-setup':
      return <Button variant="secondary" label="Set up remote host" action="set-up-remote-host" onClick={openRemoteSetupDialog} />;
    case 'update-actions':
      return <SettingsUpdateStatus />;
    case 'custom-agents':
      return <SettingsReadoutLines title="Declared agents" lines={customAgentLinesOf(settingsPayload.customAgents)} />;
    case 'workflows':
      return <SettingsWorkflowRules />;
    case 'speech-engine':
      return <SettingsSpeechEngine />;
    case 'unavailable':
      return 'Not available';
  }
}

export function renderReadout(setting: SettingsSetting): HTMLElement {
  const kind = readoutKindOf(setting.status);
  const host = el('div', READOUT_HOST_CLASS_BY_KIND[kind]);
  mountIsland(host, () => readoutContentOf(kind));
  return host;
}
