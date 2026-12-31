import { z } from 'zod';

const PRINTABLE_LINE = /^[^\p{Cc}\p{Cs}]*$/u;

function printableLine(maxChars: number) {
  return z.string().max(maxChars).regex(PRINTABLE_LINE);
}

export const MACHINE_EGRESS_MIN_PROTOCOL_VERSION = 29;
export const MACHINE_EGRESS_ROUTE = '/machine-link/egress';
export const MACHINE_EGRESS_REQUEST_SUFFIX = '/request';
export const MACHINE_EGRESS_SOCKET_SUFFIX = '/socket';
export const EGRESS_GRANT_AGENT_IDS = ['claude-code', 'codex', 'antigravity'] as const;
export const EgressAgentId = z.enum(EGRESS_GRANT_AGENT_IDS);
export type EgressAgentId = z.infer<typeof EgressAgentId>;

const ALLOWED_PLACEHOLDER_ENV_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN'] as const;
const PlaceholderEnvKey = z.enum(ALLOWED_PLACEHOLDER_ENV_KEYS);

export const REMOTE_EGRESS_WIRE_PROFILE = Object.freeze({
  minProtocol: MACHINE_EGRESS_MIN_PROTOCOL_VERSION,
  route: MACHINE_EGRESS_ROUTE,
  requestMethod: 'POST' as const,
  requestSuffix: MACHINE_EGRESS_REQUEST_SUFFIX,
  socketSuffix: MACHINE_EGRESS_SOCKET_SUFFIX,
  methodHeader: 'x-glimmervoid-egress-method',
  hostHeader: 'x-glimmervoid-egress-host',
  pathHeader: 'x-glimmervoid-egress-path',
  headContentLengthHeader: 'x-glimmervoid-egress-head-content-length',
  maxGrantTtlMs: 24 * 60 * 60 * 1000,
  placeholderAuthMaxBytes: 64 * 1024,
  allowedPlaceholderEnvKeys: ALLOWED_PLACEHOLDER_ENV_KEYS,
  agents: EGRESS_GRANT_AGENT_IDS,
});

export const EgressGrantId = z.string().regex(/^[0-9a-f]{32}$/);
const EgressGrantToken = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);

export const MachineEgressGrant = z.object({
  grantId: EgressGrantId,
  token: EgressGrantToken,
  agent: EgressAgentId,
  egressBaseUrl: z.url({ protocol: /^https?$/ }).optional(),
  hosts: z.array(printableLine(255).min(1)).min(1).max(16),
  placeholderAuthJson: z.string().max(REMOTE_EGRESS_WIRE_PROFILE.placeholderAuthMaxBytes).nullable(),
  placeholderEnv: z.partialRecord(PlaceholderEnvKey, printableLine(256).min(1)),
});
export type MachineEgressGrant = z.infer<typeof MachineEgressGrant>;
