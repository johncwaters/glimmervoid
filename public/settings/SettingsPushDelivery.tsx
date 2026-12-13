import { Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createActionStatus } from '../action-status.ts';
import { requestPushTest } from '../state/actions/update-settings.ts';
import { Button } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { pushState, pushSupportHint } from '../web-push.ts';
import { decidePushTestOutcome } from './settings-view-core.ts';

function failureReason(): string | null {
  const state = pushState.read();
  return state.kind === 'failed' ? state.reason : null;
}

function subscribedEndpoint(): string | null {
  const state = pushState.read();
  return state.kind === 'on' ? state.endpoint : null;
}

export function SettingsPushDelivery(): JSX.Element {
  const testStatus = createActionStatus('settings-telegram-test-status');
  const isSending = createSyncedSignal(false);
  const sendTest = async (): Promise<void> => {
    const endpoint = subscribedEndpoint();
    if (!endpoint) return;
    isSending.update(() => true);
    const reply = await requestPushTest(endpoint, testStatus);
    isSending.update(() => false);
    if (reply?.type !== 'push-result') return;
    const outcome = decidePushTestOutcome(reply.ok, reply.error ?? undefined);
    testStatus.show(outcome.tone ?? 'error', outcome.text);
  };
  const supportHint = pushSupportHint();
  return (
    <Show when={supportHint === null} fallback={<p class="text-meta text-text-muted">{supportHint}</p>}>
      <Switch>
        <Match when={pushState.read().kind === 'connecting'}>
          <p class="text-meta text-text-muted" role="status">Connecting this device.</p>
        </Match>
        <Match when={failureReason()}>
          <p class="settings-view-warning" role="alert">{failureReason()}</p>
        </Match>
        <Match when={subscribedEndpoint()}>
          <div class="settings-telegram-test">
            <Button variant="secondary" label="Send test notification" action="send-push-test" disabled={isSending.read()} onClick={() => { void sendTest(); }} />
            {testStatus.element}
          </div>
        </Match>
      </Switch>
    </Show>
  );
}
