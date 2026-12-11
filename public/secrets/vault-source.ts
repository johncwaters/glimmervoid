import { SecretManager } from '#shared/contracts/secrets.ts';
import { onSettingsStateChanged, settingById, storedValue } from '../settings/settings-panel-state.ts';
import type { VaultSource } from './vault-secrets-core.ts';

const VAULT_SOURCE_SETTING_ID = 'vault-source';
const VAULT_LOOK_IN_SETTING_ID = 'vault-look-in';

function storedSettingValue(settingId: string): unknown {
  const setting = settingById(settingId);
  return setting === null ? undefined : storedValue(setting);
}

export function chosenVaultSource(): VaultSource {
  const manager = SecretManager.safeParse(storedSettingValue(VAULT_SOURCE_SETTING_ID));
  return {
    isOnePassword: manager.success && manager.data === '1password',
    lookIn: String(storedSettingValue(VAULT_LOOK_IN_SETTING_ID) ?? ''),
  };
}

export function watchVaultSource(listener: (source: VaultSource) => void): () => void {
  return onSettingsStateChanged(() => listener(chosenVaultSource()));
}
