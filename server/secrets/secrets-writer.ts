import { ABORT_CONFIG_SAVE } from '../config-store.ts';
import type { ConfigStore } from '../config-store.ts';

function createSecretsWriter(configStore: Pick<ConfigStore, 'config' | 'saveAsync'>) {
  return async (mutate: (rawSecrets: unknown) => Record<string, unknown> | null): Promise<boolean> => {
    const saved = await configStore.saveAsync((savedConfig) => {
      const nextSecrets = mutate(savedConfig.secrets);
      if (!nextSecrets) return ABORT_CONFIG_SAVE;
      savedConfig.secrets = nextSecrets;
      return undefined;
    });
    if (!saved) return false;
    configStore.config.secrets = saved.secrets;
    return true;
  };
}

export { createSecretsWriter };
