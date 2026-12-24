import path from 'node:path';

const HOME_CONFIG_FILENAME = 'config.json';

interface ConfigOwnedKeys {
  keyOf: (id: string) => string;
  isOwnKey: (key: string) => boolean;
}

function configOwnedKeys(configPath: string): ConfigOwnedKeys {
  const configFilename = path.basename(configPath);
  const ownKeyPrefix = configFilename === HOME_CONFIG_FILENAME ? '' : `${configFilename}/`;
  return {
    keyOf: (id) => `${ownKeyPrefix}${id}`,
    isOwnKey: (key) => key.slice(0, key.lastIndexOf('/') + 1) === ownKeyPrefix,
  };
}

export { configOwnedKeys };
