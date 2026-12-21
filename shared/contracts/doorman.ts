import { z } from 'zod';

export const DOORMAN_PROTOCOL_VERSION = 2;

export const DoormanGithubApp = z.strictObject({
  clientId: z.string().regex(/^[A-Za-z0-9.]{1,64}$/),
  slug: z.string().regex(/^[a-z0-9-]{1,34}$/),
});
export type DoormanGithubApp = z.infer<typeof DoormanGithubApp>;

export const OFFICIAL_GITHUB_APP = { clientId: 'Iv23li7oS6MEgm5FoQ2d', slug: 'glimmervoid-cloud' } as const;

const DoormanTenant = z.strictObject({
  slug: z.string().regex(/^[a-z0-9]{12,40}$/),
  serverUrl: z.url({ protocol: /^https?$/ }),
  linkSecretPath: z.string().min(1),
  watcherHome: z.string().min(1),
});

export const DoormanTenantTable = z.strictObject({
  githubApp: DoormanGithubApp,
  tenant: DoormanTenant,
});
export type DoormanTenantTable = z.infer<typeof DoormanTenantTable>;

const ServerUrlHolder = z.object({ serverUrl: DoormanTenant.shape.serverUrl });
export const DoormanTableServerUrl = z.union([
  z.object({ tenant: ServerUrlHolder }).transform((table) => table.tenant.serverUrl),
  z.object({ tenants: z.array(ServerUrlHolder).min(1) }).transform((table) => table.tenants[0].serverUrl),
]);

export const DOORMAN_LOCK_FILE_NAME = 'doorman.lock';
export const DOORMAN_PORT_FILE_NAME = 'port';
