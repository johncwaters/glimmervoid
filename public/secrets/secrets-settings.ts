import { SECRET_MANAGER_LABELS } from '#shared/contracts/secrets.ts';
import { createActionStatus, requestFailureText } from '../action-status.ts';
import type { ActionStatusTone } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { SecretsPage } from './SecretsPage.tsx';
import { chosenVaultSource } from './vault-source.ts';

const SOURCE_TEST_TIMEOUT_MS = 130_000;

const vaultTest = createSyncedSignal({ isBusy: false, detail: '' });
const vaultTestStatus = createActionStatus('settings-vault-test-status');

function showVaultTest(tone: ActionStatusTone, message: string, detail = ''): void {
  vaultTest.update({ isBusy: tone === 'busy', detail });
  vaultTestStatus.show(tone, message);
}

function busyTestMessage(): string {
  if (!chosenVaultSource().isOnePassword) return `Checking the ${SECRET_MANAGER_LABELS.age}.`;
  return `Waiting on ${SECRET_MANAGER_LABELS['1password']}. Confirm there if it asks.`;
}

async function runVaultTest(): Promise<void> {
  showVaultTest('busy', busyTestMessage());
  try {
    const reply = await sendControlRequest('secret-source-test', { lookIn: chosenVaultSource().lookIn }, { timeoutMs: SOURCE_TEST_TIMEOUT_MS });
    if (reply.type !== 'secret-source-test-result') return showVaultTest('error', 'The server sent an unexpected reply.');
    showVaultTest(reply.ok ? 'ok' : 'error', reply.message, reply.detail);
  } catch (reason) {
    showVaultTest('error', requestFailureText(reason, SOURCE_TEST_TIMEOUT_MS));
  }
}

function renderSecretsPage(container: HTMLElement): void {
  mountIsland(container, SecretsPage);
}

export { renderSecretsPage, runVaultTest, vaultTest, vaultTestStatus };
