import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { settingsHash } from '../settings-link.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { tagDescriptor } from '../ui/tag-core.ts';

interface SettingsRowHeadingProps {
  setting: SettingsSetting;
  section: SettingsSection;
  showExperimentalTag: boolean;
}

const experimentalTag = tagDescriptor({ text: 'Experimental', tone: 'warning' });

export function ExperimentalTag(): JSX.Element {
  return <span class={[experimentalTag.className, 'settings-view-experimental-tag']} data-tone={experimentalTag.tone} data-shape={experimentalTag.shape}>{experimentalTag.text}</span>;
}

export function SettingsRowHeading(props: SettingsRowHeadingProps): JSX.Element {
  return (
    <div class="settings-view-setting-heading">
      <h2 class="settings-view-setting-title" id={props.setting.id}>{props.setting.title}</h2>
      <Show when={props.showExperimentalTag}>
        <ExperimentalTag />
      </Show>
      <Show when={props.setting.id === 'flying-animals' || props.setting.id === 'nox-companion'}>
        <span class="settings-motion-hint">Paused by Lite mode</span>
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
