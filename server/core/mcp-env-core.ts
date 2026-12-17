const MCP_CREDENTIAL_ENV = 'GLIMMERVOID_MCP_TOKEN';
const PACK_SECRET_ENV_PREFIX = 'GLIMMERVOID_PACK_';
const PACK_URL_FLAG = 'pack-url';
const PACK_SECRET_ENV_FLAG = 'pack-secret-env';

function packSecretEnvName(secret: string): string {
  return `${PACK_SECRET_ENV_PREFIX}${secret}`;
}

export {
  MCP_CREDENTIAL_ENV,
  PACK_SECRET_ENV_FLAG,
  PACK_SECRET_ENV_PREFIX,
  PACK_URL_FLAG,
  packSecretEnvName,
};
