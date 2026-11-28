import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { UpdateProgressDisplay } from './settings-view-core.ts';

export function SettingsUpdateSteps(props: { progress: UpdateProgressDisplay }): JSX.Element {
  return (
    <>
      <ol class="settings-update-steps">
        <For each={props.progress.steps}>
          {(step) => (
            <li class="settings-update-step" data-status={step.status}>
              <span class="settings-update-step-state">{step.status}</span>
              <span class="settings-update-step-label">{step.label}</span>
            </li>
          )}
        </For>
      </ol>
      <Show when={props.progress.hasOutput}>
        <Show when={props.progress.outputCaption}>
          {(caption) => <div class="settings-update-output-label">{caption()}</div>}
        </Show>
        <pre class="settings-update-output" data-step={props.progress.outputStepId ?? undefined}>
          {props.progress.outputText}
        </pre>
      </Show>
    </>
  );
}

