import path from 'node:path';
import { HAND_LINKS_FILENAME, HOST_SIGNING_KEY_FOLDER_NAME, MACHINE_LINKS_FILENAME, PAIRINGS_FILENAME, PAIRINGS_SEEN_FILENAME, WEB_PUSH_FILENAME, configBackupPath } from '../../core/glimmervoid-state-core.ts';

const VAULT_COMPANION_FILENAME = 'vault-companion.json';
const WATCHER_LINK_KEY_FILENAME = 'watcher-link.key';
const SECRETS_DIRNAME = 'secrets';
const CONFIG_SECRETS_FILENAME = 'config-secrets.json';
const AGE_STORE_FILENAME = 'age-store.toml';
const AGE_KEY_FILENAME = 'age-key.txt';
function retiredConfigBackupPaths(configPath: string): string[] {
  return [`${configPath}.boot.bak`, `${configPath}.invalid.bak`];
}

function configSecretsFilename(configPath: string): string {
  const configFilename = path.basename(configPath);
  if (configFilename === 'config.json') return CONFIG_SECRETS_FILENAME;
  return `${configFilename}.secrets.json`;
}

function configSecretsPath(configPath: string): string {
  return path.join(path.dirname(configPath), SECRETS_DIRNAME, configSecretsFilename(configPath));
}

function vaultCompanionPath(glimmervoidHome: string): string {
  return path.join(glimmervoidHome, SECRETS_DIRNAME, VAULT_COMPANION_FILENAME);
}

function legacyVaultCompanionPath(glimmervoidHome: string): string {
  return path.join(glimmervoidHome, VAULT_COMPANION_FILENAME);
}

function watcherLinkKeyPath(glimmervoidHome: string): string {
  return path.join(glimmervoidHome, SECRETS_DIRNAME, WATCHER_LINK_KEY_FILENAME);
}

function ageStorePaths(glimmervoidHome: string): { storePath: string; keyPath: string } {
  const secretsFolder = path.join(glimmervoidHome, SECRETS_DIRNAME);
  return { storePath: path.join(secretsFolder, AGE_STORE_FILENAME), keyPath: path.join(secretsFolder, AGE_KEY_FILENAME) };
}

function legacyWatcherLinkKeyPath(glimmervoidHome: string): string {
  return path.join(glimmervoidHome, WATCHER_LINK_KEY_FILENAME);
}

function movedSecretPath(legacySecretPath: string): string {
  return path.join(path.dirname(legacySecretPath), SECRETS_DIRNAME, path.basename(legacySecretPath));
}

function glimmervoidSecretPaths({ glimmervoidHome, configPath, stateRoot }: { glimmervoidHome: string; configPath: string; stateRoot: string }): string[] {
  return [...new Set([
    configPath,
    configBackupPath({ configPath, stateRoot }),
    path.dirname(configSecretsPath(configPath)),
    ...[stateRoot, path.dirname(configPath)].flatMap((folder) => [HOST_SIGNING_KEY_FOLDER_NAME, HAND_LINKS_FILENAME, MACHINE_LINKS_FILENAME, PAIRINGS_FILENAME, PAIRINGS_SEEN_FILENAME, WEB_PUSH_FILENAME].map((name) => path.join(folder, name))),
    path.join(glimmervoidHome, SECRETS_DIRNAME),
    legacyVaultCompanionPath(glimmervoidHome),
    legacyWatcherLinkKeyPath(glimmervoidHome),
  ])];
}

export { ageStorePaths, configSecretsPath, glimmervoidSecretPaths, legacyVaultCompanionPath, legacyWatcherLinkKeyPath, movedSecretPath, retiredConfigBackupPaths, vaultCompanionPath, watcherLinkKeyPath };
