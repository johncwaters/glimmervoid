import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { disclosureDescriptor } from '../ui/disclosure-core.ts';
import { SettingsUpdateSteps } from './SettingsUpdateSteps.tsx';
import type { UpdateProgressDisplay } from './settings-view-core.ts';

export function SettingsUpdateProgress(props: { progress: UpdateProgressDisplay }): JSX.Element {
  const descriptor = disclosureDescriptor({});
  return (
    <div class="settings-update-progress" data-state={props.progress.state} role="status">
      <Show when={props.progress.terminalLine}>
        {(line) => <div class={props.progress.terminalClass}>{line()}</div>}
      </Show>
      <Show when={props.progress.isFailed} fallback={<SettingsUpdateSteps progress={props.progress} />}>
        <details class={descriptor.className} data-marker={descriptor.marker}>
          <summary class={[descriptor.summaryClassName, 'settings-update-details-summary']}>
            <span class={descriptor.markerClassName} aria-hidden="true" />
            Show details
          </summary>
          <div class={[descriptor.bodyClassName, 'settings-update-details']}>
            <Show when={props.progress.failureDetail}>
              {(detail) => <div class="settings-update-failure-detail">{detail()}</div>}
            </Show>
            <SettingsUpdateSteps progress={props.progress} />
          </div>
        </details>
      </Show>
    </div>
  );
}
