import { z } from 'zod';

export const MAX_NAMES_PER_NEED = 32;
const MAX_NEED_REASON_LENGTH = 300;
const MAX_NEED_WAIT_SECONDS = 60;

export const SecretName = z.string({ error: 'a secret name must be a string' })
  .regex(/^[A-Z_][A-Z0-9_]{0,127}$/, { error: 'a secret name must be an environment variable name in capitals, for example OPENAI_API_KEY' });

const PACK_VAULT_NAME_PREFIX = 'GLIMMERVOID_PACK_';

export function isPackVaultName(name: string): boolean {
  return name.startsWith(PACK_VAULT_NAME_PREFIX);
}

export function packVaultName(packName: string, settingKey: string): string {
  return `${PACK_VAULT_NAME_PREFIX}${packName.toUpperCase().replaceAll('-', '_')}__${settingKey}`;
}

const MAX_LOOK_IN_LENGTH = 200;
const MAX_SAVED_VALUE_LENGTH = 65_536;

export const SecretManager = z.enum(['1password', 'age'], { error: 'vault.manager must be 1password or age' });

export const SECRET_MANAGER_LABELS: Readonly<Record<z.infer<typeof SecretManager>, string>> = Object.freeze({ '1password': '1Password', age: 'Glimmervoid vault' });

export function vaultManagerOf(vault: { manager?: unknown; lookIn?: unknown } | undefined): z.infer<typeof SecretManager> {
  const savedManager = SecretManager.safeParse(vault?.manager);
  if (savedManager.success) return savedManager.data;
  const lookIn = typeof vault?.lookIn === 'string' ? vault.lookIn.trim() : '';
  return lookIn === '' ? 'age' : '1password';
}

export const SecretLookIn = z.string({ error: 'vault.lookIn must be a string' }).trim()
  .max(MAX_LOOK_IN_LENGTH, { error: `vault.lookIn must be at most ${MAX_LOOK_IN_LENGTH} characters` })
  .regex(/^\P{Cc}*$/u, { error: 'vault.lookIn cannot hold control characters' });

export const OnePasswordSource = z.object({
  manager: z.literal('1password'),
  lookIn: SecretLookIn.min(1, { error: 'Type the vault to look in first' }),
}).strict();

const AgeFileSource = z.object({ manager: z.literal('age') }).strict();

export const SecretSource = z.discriminatedUnion('manager', [OnePasswordSource, AgeFileSource]);

export const SecretSourceTestResult = z.object({ ok: z.boolean(), message: z.string(), detail: z.string() }).strict();

const NEED_STATUSES = ['delivered', 'pending', 'denied', 'no-source', 'failed'] as const;
export const NeedStatus = z.enum(NEED_STATUSES);

const NeededName = SecretName.refine((name) => !isPackVaultName(name), { error: 'a GLIMMERVOID_PACK_ secret belongs to a pack and only reaches that pack\'s commands' });

export const AgentNeedRequest = z.object({
  names: z.array(NeededName, { error: 'names must be a list of secret names' })
    .min(1, { error: 'name at least one secret' })
    .max(MAX_NAMES_PER_NEED, { error: `name at most ${MAX_NAMES_PER_NEED} secrets at once` }),
  rejected: z.array(NeededName, { error: 'rejected must be a list of secret names' })
    .max(MAX_NAMES_PER_NEED, { error: `name at most ${MAX_NAMES_PER_NEED} rejected secrets at once` })
    .optional(),
  reason: z.string({ error: 'reason must be a string' }).trim()
    .min(1, { error: 'reason must not be empty' })
    .max(MAX_NEED_REASON_LENGTH, { error: `reason must be at most ${MAX_NEED_REASON_LENGTH} characters` })
    .regex(/^\P{Cc}*$/u, { error: 'reason cannot hold control characters' })
    .optional(),
  waitSeconds: z.number({ error: 'waitSeconds must be a number' }).int({ error: 'waitSeconds must be a whole number' })
    .min(1, { error: 'waitSeconds must be at least 1' })
    .max(MAX_NEED_WAIT_SECONDS, { error: `waitSeconds must be at most ${MAX_NEED_WAIT_SECONDS}` })
    .optional(),
}).strict().refine(({ names, rejected = [] }) => rejected.every((name) => names.includes(name)), { error: 'every rejected name must also be in names', path: ['rejected'] });

const NeedResult = z.object({
  name: SecretName,
  status: NeedStatus,
  note: z.string(),
}).strict();

export const AgentNeedReply = z.object({
  ok: z.literal(true),
  results: z.array(NeedResult),
  envFile: z.null(),
}).strict();

export const AgentSecretsRequest = z.object({
  only: AgentNeedRequest.shape.names.refine((names) => new Set(names).size === names.length, { error: 'give each secret name only once' }),
}).strict();

export const AgentSecretsEnvReply = z.object({
  ok: z.literal(true),
  commandStatus: NeedStatus,
  valuesByName: z.record(SecretName, z.string()),
  missingNames: z.array(SecretName),
}).strict();

export const SecretApproval = z.object({
  isAllowed: z.boolean(),
}).strict();

export const SecretValue = z.string().min(1, { error: 'a saved value must not be empty' }).max(MAX_SAVED_VALUE_LENGTH, { error: `a saved value must be at most ${MAX_SAVED_VALUE_LENGTH} characters` });

export const SecretDecision = z.object({
  id: z.string().min(1),
  choice: z.enum(['deny', 'allow-once', 'allow-always']),
  names: z.array(SecretName).min(1).max(MAX_NAMES_PER_NEED),
  newValuesByName: z.record(SecretName, SecretValue).optional(),
}).strict();

const SECRET_REQUEST_PHASES = ['needs-source', 'asking', 'reading', 'failed'] as const;

export const SecretRequestCard = z.object({
  names: z.array(SecretName),
  reason: z.string().nullable(),
  phase: z.enum(SECRET_REQUEST_PHASES),
  readingName: SecretName.nullable(),
  missingNames: z.array(SecretName),
  rejectedNames: z.array(SecretName),
  from: z.string().nullable(),
  failure: z.object({ message: z.string(), detail: z.string() }).strict().nullable(),
}).strict();

export const AgeFileRemove = z.object({
  name: SecretName,
}).strict();

export const AgeFileUpdate = AgeFileRemove.extend({ value: SecretValue }).strict();

export const SecretRevoke = z.object({
  project: z.string().min(1),
  name: SecretName,
}).strict();

const ApprovalRow = z.object({
  name: SecretName,
  isAllowed: z.boolean(),
}).strict();

export const ProjectApprovals = z.object({
  project: z.string(),
  approvals: z.array(ApprovalRow),
}).strict();

export type SecretName = z.infer<typeof SecretName>;
export type SecretManager = z.infer<typeof SecretManager>;
export type SecretSource = z.infer<typeof SecretSource>;
export type OnePasswordSource = z.infer<typeof OnePasswordSource>;
export type SecretSourceTestResult = z.infer<typeof SecretSourceTestResult>;
export type NeedStatus = z.infer<typeof NeedStatus>;
export type AgentNeedRequest = z.infer<typeof AgentNeedRequest>;
export type AgentNeedReply = z.infer<typeof AgentNeedReply>;
export type AgentSecretsRequest = z.infer<typeof AgentSecretsRequest>;
export type AgentSecretsEnvReply = z.infer<typeof AgentSecretsEnvReply>;
export type SecretApproval = z.infer<typeof SecretApproval>;
export type SecretDecision = z.infer<typeof SecretDecision>;
export type AgeFileRemove = z.infer<typeof AgeFileRemove>;
export type AgeFileUpdate = z.infer<typeof AgeFileUpdate>;
export type SecretRequestCard = z.infer<typeof SecretRequestCard>;
export type SecretRevoke = z.infer<typeof SecretRevoke>;
export type ProjectApprovals = z.infer<typeof ProjectApprovals>;
