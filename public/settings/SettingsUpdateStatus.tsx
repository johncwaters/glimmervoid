import { For, Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import { formatAgo } from '../poll-ago.ts';
import { Button } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { UpdateActionId } from '../updates-view-core.ts';
import { onSettingsUpdateChanged, requestUpdateApply, requestUpdateCheck, restartServer, settingsUpdateState } from './settings-panel-bridge.ts';
import { settingsPayload } from './settings-panel-state.ts';
import { SettingsUpdateProgress } from './SettingsUpdateProgress.tsx';
import { updateStatusDisplayOf } from './settings-view-core.ts';

const UPDATE_TIME_FORMATTERS = {
  formatAgo,
  formatDateTime: (timestampMs: number) => clock.format(timestampMs, 'date-time'),
};

function runUpdateAction(actionId: UpdateActionId): void {
  switch (actionId) {
    case 'update':
      void requestUpdateApply();
      return;
    case 'restart':
      restartServer();
      return;
    case 'check':
      void requestUpdateCheck();
  }
}

export function SettingsUpdateStatus(): JSX.Element {
  const updateFrames = createSyncedSignal(0);
  onSettled(() => onSettingsUpdateChanged(() => updateFrames.update((count) => count + 1)));
  const display = createMemo(() => {
    updateFrames.read();
    return updateStatusDisplayOf(settingsUpdateState(), settingsPayload.checkForUpdates, UPDATE_TIME_FORMATTERS);
  });

  return (
    <>
      <div class="settings-update-summary" data-tone={display().tone}>{display().headline}</div>
      <div class="settings-update-fact">
        <span class="settings-update-fact-label">Running</span>
        {display().runningText}
      </div>
      <Show when={display().showLatest}>
        <div class="settings-update-fact">
          <span class="settings-update-fact-label">Latest</span>
          {display().latestLabel}
          <Show when={display().latestReleaseUrl}>
            {(releaseUrl) => <a class="settings-link" href={releaseUrl()} target="_blank" rel="noopener noreferrer">View release</a>}
          </Show>
        </div>
      </Show>
      <Show when={display().showLastChecked}>
        <div class="settings-update-fact">
          <span class="settings-update-fact-label">Last checked</span>
          {display().lastCheckedText}
        </div>
      </Show>
      <div class="settings-update-actions">
        <Show when={display().actions.length > 0}>
          <div class="settings-update-buttons">
            <For each={display().actions}>
              {(action) => (
                <Button variant={action.variant} label={action.label} action={action.action} disabled={action.isDisabled} onClick={() => runUpdateAction(action.id)} />
              )}
            </For>
          </div>
        </Show>
        <Show when={display().checkStatusText}>
          {(text) => <span class="settings-update-action-status" role="status">{text()}</span>}
        </Show>
        <Show when={display().note}>
          {(text) => <span class="settings-update-action-status" role="status">{text()}</span>}
        </Show>
        <Show when={display().command}>
          {(command) => <code class="settings-update-command">{command()}</code>}
        </Show>
      </div>
      <Show when={display().progress}>
        {(progress) => <SettingsUpdateProgress progress={progress()} />}
      </Show>
    </>
  );
}
