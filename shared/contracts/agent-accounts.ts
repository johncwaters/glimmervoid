import { z } from 'zod';

const AGENT_ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const AgentAccountId = z.string({ error: 'an agent account id must be a string' })
  .regex(AGENT_ACCOUNT_ID_RE, { error: 'an agent account id must be 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit' });
export type AgentAccountId = z.infer<typeof AgentAccountId>;

export const LANE_ACCOUNT_AGENT_ID = 'claude-code';

export const LaneAccountLane = z.enum(['team-review', 'radar', 'community', 'task-title']);
export type LaneAccountLane = z.infer<typeof LaneAccountLane>;

export const LaneAccounts = z.partialRecord(LaneAccountLane, AgentAccountId.nullable(), { error: 'laneAccounts must map a lane to an agentAccounts id, or to null for the machine login' });
export type LaneAccounts = z.infer<typeof LaneAccounts>;

export const DEFAULT_LOCAL_ACCOUNT_LABEL = 'Local login';

export function comparableAccountLabelOf(label: string): string {
  return label.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
}

const EMAIL_SHAPED_LABEL = /^[^\s@]+@\S*$/u;

export function isEmailShapedLabel(label: string): boolean {
  return EMAIL_SHAPED_LABEL.test(label.trim());
}

export function clashingLabelOf(candidateLabel: string, shownLabels: readonly string[]): string | undefined {
  const comparableCandidate = comparableAccountLabelOf(candidateLabel);
  return shownLabels.find((shownLabel) => comparableAccountLabelOf(shownLabel) === comparableCandidate);
}

export function defaultAccountLabelOf(agentDisplayName: string, shownLabels: readonly string[]): string {
  for (let accountNumber = 1; ; accountNumber++) {
    const candidateLabel = `${agentDisplayName} account ${accountNumber}`;
    if (clashingLabelOf(candidateLabel, shownLabels) === undefined) return candidateLabel;
  }
}

export function shownLocalAccountLabelOf(localAccountLabels: Readonly<Record<string, string>> | undefined, agent: string): string {
  return localAccountLabels !== undefined && Object.hasOwn(localAccountLabels, agent) ? localAccountLabels[agent] : DEFAULT_LOCAL_ACCOUNT_LABEL;
}

function agentAccountLabelSchema(fieldName: string) {
  return z.string({ error: `${fieldName} must be a string` })
    .min(1, { error: `${fieldName} must not be empty` })
    .max(60, { error: `${fieldName} must be at most 60 characters` });
}

export const AgentAccount = z.strictObject({
  id: AgentAccountId,
  agent: z.string({ error: 'agentAccounts[].agent must be a string' }).min(1, { error: 'agentAccounts[].agent must not be empty' }),
  label: agentAccountLabelSchema('agentAccounts[].label'),
  folder: z.string({ error: 'agentAccounts[].folder must be a string' }).min(1, { error: 'agentAccounts[].folder must not be empty' }),
});
export type AgentAccount = z.infer<typeof AgentAccount>;

export const AgentAccounts = z.array(AgentAccount, { error: 'agentAccounts must be an array' })
  .superRefine((accounts, ctx) => {
    const seenIds = new Set<string>();
    for (const [index, account] of accounts.entries()) {
      if (seenIds.has(account.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: `agentAccounts[${index}].id "${account.id}" is declared more than once` });
      seenIds.add(account.id);
    }
  });

export const AgentAccountDefaults = z.record(
  z.string({ error: 'agentAccountDefaults keys must be agent ids' }),
  AgentAccountId,
  { error: 'agentAccountDefaults must map an agent id to an agentAccounts id' },
);
export type AgentAccountDefaults = z.infer<typeof AgentAccountDefaults>;

export const AgentLocalAccountLabels = z.record(
  z.string({ error: 'agentLocalAccountLabels keys must be agent ids' }),
  agentAccountLabelSchema('agentLocalAccountLabels value'),
  { error: 'agentLocalAccountLabels must map an agent id to a label of 1 to 60 characters' },
);
export type AgentLocalAccountLabels = z.infer<typeof AgentLocalAccountLabels>;

export const AgentAccountLogin = z.strictObject({
  state: z.enum(['signed-in', 'signed-out', 'connecting', 'failed', 'unchecked']),
  verificationUrl: z.string().nullable(),
  userCode: z.string().nullable(),
  needsPastedCode: z.boolean(),
  reason: z.string().nullable(),
});
export type AgentAccountLogin = z.infer<typeof AgentAccountLogin>;

export const AgentAccountStatus = z.strictObject({
  accountId: AgentAccountId.nullable(),
  agent: z.string(),
  label: z.string(),
  plan: z.string().nullable(),
  detail: z.string().nullable(),
  login: AgentAccountLogin,
  usedBy: z.array(z.string()),
  isPending: z.boolean(),
  isDefault: z.boolean(),
  lanes: z.array(LaneAccountLane),
});
export type AgentAccountStatus = z.infer<typeof AgentAccountStatus>;

export const AgentAccountStatuses = z.array(AgentAccountStatus);
