import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { SettingsUpdateSteps } from './SettingsUpdateSteps.tsx';
import type { UpdateProgressDisplay } from './settings-view-core.ts';

export function SettingsUpdateProgress(props: { progress: UpdateProgressDisplay }): JSX.Element {
  return (
    <div class="settings-update-progress" data-state={props.progress.state} role="status">
      <Show when={props.progress.terminalLine}>
        {(line) => (
          <Show when={props.progress.isFailed} fallback={<div class="settings-update-terminal">{line()}</div>}>
            <ErrorLine text={line()} />
          </Show>
        )}
      </Show>
      <Show when={props.progress.isFailed} fallback={<SettingsUpdateSteps progress={props.progress} />}>
        <Disclosure summary="Show details" summaryClass="settings-update-details-summary" bodyClass="settings-update-details">
          <Show when={props.progress.failureDetail}>
            {(detail) => <div class="settings-update-failure-detail">{detail()}</div>}
          </Show>
          <SettingsUpdateSteps progress={props.progress} />
        </Disclosure>
      </Show>
    </div>
  );
}
