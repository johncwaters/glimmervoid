import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { settingsHash } from '../settings-link.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { tagDescriptor } from '../ui/tag-core.ts';
import { replaceSettingsHash } from './settings-panel-state.ts';

interface SettingsRowHeadingProps {
  setting: SettingsSetting;
  section: SettingsSection;
  showExperimentalTag: boolean;
}

export function SettingsRowHeading(props: SettingsRowHeadingProps): JSX.Element {
  const experimentalTag = tagDescriptor({ text: 'Experimental', tone: 'warning' });
  return (
    <div class="settings-view-setting-heading">
      <h2 class="settings-view-setting-title" id={props.setting.id} ref={(heading) => heading.addEventListener('click', () => replaceSettingsHash(props.section.id, props.setting.id))}>{props.setting.title}</h2>
      <Show when={props.showExperimentalTag}>
        <span class={[experimentalTag.className, 'settings-view-experimental-tag']} data-tone={experimentalTag.tone} data-shape={experimentalTag.shape}>{experimentalTag.text}</span>
      </Show>
      <CopyButton
        variant="quiet"
        size="small"
        label="#"
        accessibleLabel="Copy link"
        action="copy-setting-link"
        text={() => new URL(settingsHash(props.section.id, props.setting.id), location.href).href}
      />
    </div>
  );
}
