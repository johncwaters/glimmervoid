import { SECRET_MANAGER_LABELS, SecretManager } from '#shared/contracts/secrets.ts';
import { createActionStatus, requestFailureText } from '../action-status.ts';
import type { ActionStatusTone } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { el } from '../dom-helpers.ts';
import { settingById, storedValue } from '../settings/settings-panel-state.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { SecretsPage } from './SecretsPage.tsx';
import { buildGithubConnectSection } from './github-connect.ts';
import { buildCommitSigningSection } from './commit-signing.ts';

const VAULT_SOURCE_SETTING_ID = 'vault-source';
const SOURCE_TEST_TIMEOUT_MS = 130_000;

const vaultTest = createSyncedSignal({ isBusy: false, detail: '' });
const vaultTestStatus = createActionStatus('settings-vault-test-status');

function showVaultTest(tone: ActionStatusTone, message: string, detail = ''): void {
  vaultTest.update({ isBusy: tone === 'busy', detail });
  vaultTestStatus.show(tone, message);
}

function chosenSourceLabel(): string {
  const sourceSetting = settingById(VAULT_SOURCE_SETTING_ID);
  const manager = SecretManager.safeParse(sourceSetting === null ? undefined : storedValue(sourceSetting));
  return SECRET_MANAGER_LABELS[manager.success ? manager.data : 'age'];
}

function busyTestMessage(): string {
  const sourceLabel = chosenSourceLabel();
  if (sourceLabel === SECRET_MANAGER_LABELS.age) return 'Checking the age file.';
  return `Waiting on ${sourceLabel}. Confirm there if it asks.`;
}

async function runVaultTest(lookIn: string): Promise<void> {
  showVaultTest('busy', busyTestMessage());
  try {
    const reply = await sendControlRequest('secret-source-test', { lookIn }, { timeoutMs: SOURCE_TEST_TIMEOUT_MS });
    if (reply.type !== 'secret-source-test-result') return showVaultTest('error', 'The server sent an unexpected reply.');
    showVaultTest(reply.ok ? 'ok' : 'error', reply.message, reply.detail);
  } catch (reason) {
    showVaultTest('error', requestFailureText(reason, SOURCE_TEST_TIMEOUT_MS));
  }
}

function renderSecretsPage(container: HTMLElement): void {
  mountIsland(container, SecretsPage);
}

function renderGithubPage(container: HTMLElement): void {
  const githubStack = el('div', 'settings-view-stack');
  githubStack.append(buildGithubConnectSection(), buildCommitSigningSection());
  container.append(githubStack);
}

export { chosenSourceLabel, renderGithubPage, renderSecretsPage, runVaultTest, vaultTest, vaultTestStatus };
