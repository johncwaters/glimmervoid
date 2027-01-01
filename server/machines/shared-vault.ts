import type { Session } from '../../session/sessions.ts';
import type { ConfigStore } from '../config-store.ts';
import { createHomeVault } from '../secrets/home-vault.ts';
import type { HomeVault, HomeVaultOptions, OwnAgeFile } from '../secrets/home-vault.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { ChildMachines } from './child-machines.ts';
import type { LinkedHome } from './linked-home-requests.ts';
import { createLinkedVaults } from './linked-vaults.ts';

interface SharedVaultOptions extends Pick<HomeVaultOptions, 'isDeviceTrusted' | 'isVaultHomeConnected' | 'sendToHome'> {
  isLinkBack: (machineId: string) => boolean;
  configStore: Pick<ConfigStore, 'config' | 'configPath'>;
  machines: ChildMachines;
  listSessions: () => Session[];
  isListedOn: (machineId: string, sessionId: string) => boolean;
}

function createSharedVault({ configStore, machines, listSessions, isListedOn, isLinkBack, ...link }: SharedVaultOptions) {
  let homeVault: HomeVault | null = null;
  const sessionOf = (sessionId: string): Session | undefined => listSessions().find(({ id }) => id === sessionId);

  return {
    current: (): HomeVault | null => homeVault,
    homeJoined: (home: LinkedHome): void => homeVault?.homeJoined(home),
    share: ({ broker, ownAgeFile }: { broker: SecretsBroker; ownAgeFile: OwnAgeFile }): HomeVault => {
      createLinkedVaults({ machines, broker, ownStoreId: ownAgeFile.recipient, isSessionOf: (machineId, sessionId) => isListedOn(machineId, sessionId) && sessionOf(sessionId) === undefined });
      homeVault = createHomeVault({
        ...link, ownBroker: broker, ownAgeFile, configPath: configStore.configPath,
        hasLinkedMachines: () => (configStore.config.machines ?? []).some(({ id }) => !isLinkBack(id)),
        alertSession: (sessionId, names) => { sessionOf(sessionId)?.raiseAttention('secret', `asks for ${names.join(', ')}: allow or deny in Display on the main machine`); },
      });
      return homeVault;
    },
  };
}

export { createSharedVault };
