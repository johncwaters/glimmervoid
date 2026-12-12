import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { PackSettings } from './PackSettings.tsx';
import type { PackSetupView } from './pack-page-core.ts';
import type { SettingsRequest } from './pack-settings-view.ts';

interface PackSetupProps {
  setup: PackSetupView;
  requestSettings: SettingsRequest;
}

export function PackSetup(props: PackSetupProps): JSX.Element {
  return (
    <section class="pack-page-setup" aria-label="Use this pack">
      <Show when={props.setup.settingsKey} keyed>
        {(_settingsKey) => <Show when={props.setup.settingsRow}>{(row) => <PackSettings row={row()} requestSettings={props.requestSettings} />}</Show>}
      </Show>
      <Show when={props.setup.sessionsNote}>{(note) => <p class="pack-page-note">{note()}</p>}</Show>
    </section>
  );
}
