import { Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import { createActionStatus } from '../action-status.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { requestPushTest } from '../state/actions/update-settings.ts';
import { Button } from '../ui/Button.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Message } from '../ui/Message.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { pushState, pushSupportHint } from '../web-push.ts';
import { decidePushTestOutcome, pushFailureLineOf } from './settings-view-core.ts';

function failureReason(): string | null {
  const state = pushState.read();
  return state.kind === 'failed' ? state.reason : null;
}

function subscribedEndpoint(): string | null {
  const state = pushState.read();
  return state.kind === 'on' ? state.endpoint : null;
}

function lastPushFailureLine(): string | null {
  return pushFailureLineOf(settingsPayloadSnapshot().pushFailure, (failedAt) => clock.format(failedAt, 'date-time'));
}

export function SettingsPushDelivery(): JSX.Element {
  const testStatus = createActionStatus('settings-telegram-test-status');
  const isSending = createSyncedSignal(false);
  const failureLine = createSyncedSignal(lastPushFailureLine());
  const sendTest = async (): Promise<void> => {
    const endpoint = subscribedEndpoint();
    if (!endpoint) return;
    isSending.update(() => true);
    const reply = await requestPushTest(endpoint, testStatus);
    isSending.update(() => false);
    failureLine.update(lastPushFailureLine);
    if (reply?.type !== 'push-result') return;
    const outcome = decidePushTestOutcome(reply.ok, reply.error ?? undefined);
    testStatus.show(outcome.tone ?? 'error', outcome.text);
  };
  const supportHint = pushSupportHint();
  return (
    <>
      <Show when={supportHint === null} fallback={<p class="text-meta text-text-muted">{supportHint}</p>}>
        <Switch>
          <Match when={pushState.read().kind === 'connecting'}>
            <p class="text-meta text-text-muted" role="status">Connecting this device.</p>
          </Match>
          <Match when={failureReason()}>
            <Message tone="error" text={failureReason()} />
          </Match>
          <Match when={subscribedEndpoint()}>
            <div class="settings-telegram-test">
              <Button variant="secondary" label="Send test notification" action="send-push-test" disabled={isSending.read()} onClick={() => { void sendTest(); }} />
              {testStatus.element}
            </div>
          </Match>
        </Switch>
      </Show>
      <ErrorLine text={failureLine.read() ?? ''} />
    </>
  );
}
