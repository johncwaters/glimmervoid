import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import { createActionStatus } from '../action-status.ts';
import { Button } from '../ui/Button.tsx';
import { Message } from '../ui/Message.tsx';
import { Tag } from '../ui/Tag.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { sendTelegramTest } from './settings-panel-bridge.ts';
import { settingsPayload } from './settings-panel-state.ts';
import { telegramDeliveryLinesOf } from './settings-view-core.ts';
import { isTelegramConfigured } from './settings-status-core.ts';

function formatFailedAt(failedAt: number): string {
  return clock.format(failedAt, 'date-time');
}

export function SettingsTelegramDelivery(): JSX.Element {
  const testStatus = createActionStatus('settings-telegram-test-status');
  const isSending = createSyncedSignal(false);
  const deliveryLines = createSyncedSignal(telegramDeliveryLinesOf(settingsPayload.telegramDelivery, formatFailedAt));
  const sendTest = async (): Promise<void> => {
    isSending.update(() => true);
    await sendTelegramTest(testStatus);
    isSending.update(() => false);
    deliveryLines.update(() => telegramDeliveryLinesOf(settingsPayload.telegramDelivery, formatFailedAt));
  };
  const configured = isTelegramConfigured(settingsPayload);
  return (
    <>
      <div class="settings-telegram-delivery-lines">
        <For each={deliveryLines.read()}>{(line) => <Message tone="warning" text={line} />}</For>
      </div>
      <div class="settings-telegram-test">
        <Tag text={configured ? 'Configured' : 'Not configured'} tone={configured ? 'accent' : 'muted'} />
        <Button variant="secondary" label="Send test message" action="send-telegram-test" disabled={isSending.read()} onClick={() => { void sendTest(); }} />
        {testStatus.element}
      </div>
    </>
  );
}
