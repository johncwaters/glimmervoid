import { z } from 'zod';
import { AgentHookGroup, AgentNote } from '../hooks.ts';
import { AgentAccountId, AgentAccountStatuses, LaneAccountLane } from '../agent-accounts.ts';
import { GithubRepositoryKey } from '../machines.ts';
import { requestId, loose, looseCollection, looseMutatingReply, openObject, nullableString, optionalTimestamp, optionalError, opaqueObject, ConnectableAgent, SignInAgent, TelegramDeliveryStatus } from './control-fields.ts';

export const MAX_CLONE_SOURCES_PER_REQUEST = 200;

export const RepositoryCloneJob = z.object({
  source: z.string(),
  name: z.string(),
  state: z.enum(['queued', 'cloning', 'done', 'failed', 'cancelled']),
  progress: z.string(),
  path: z.string().optional(),
  error: z.string().optional(),
});
export type RepositoryCloneJob = z.infer<typeof RepositoryCloneJob>;
export const RepositoryCloneJobs = z.array(RepositoryCloneJob);

export const settingsClientVariants = [
  loose('get-settings', { requestId }),
  loose('start-remote-setup', { agent: ConnectableAgent, machineId: z.string().max(64).optional(), requestId }),
  loose('get-agent-accounts', { requestId }),
  loose('agent-account-add', { agent: ConnectableAgent, requestId }),
  loose('agent-account-sign-in', { agent: SignInAgent, accountId: AgentAccountId.nullable(), requestId }),
  loose('agent-account-cancel', { agent: SignInAgent, accountId: AgentAccountId.nullable(), requestId }),
  loose('agent-account-code', { agent: SignInAgent, accountId: AgentAccountId.nullable(), code: z.string(), requestId }),
  loose('agent-account-remove', { accountId: AgentAccountId, requestId }),
  loose('agent-account-rename', { accountId: AgentAccountId.nullable(), agent: z.string().min(1).optional(), label: z.string(), requestId }),
  loose('agent-account-default', { agent: z.string().min(1), accountId: AgentAccountId.nullable(), requestId }),
  loose('agent-lane-account', { lane: LaneAccountLane, followsDefault: z.boolean(), accountId: AgentAccountId.nullable(), requestId }),
  loose('update-settings', { settings: z.record(z.string(), z.unknown()), requestId }),
  loose('scan-repo-roots', { requestId, includeSuggestions: z.boolean().optional(), includeActivity: z.boolean().optional() }),
  loose('add-repo-roots', { requestId, roots: z.array(z.string().min(1).max(4096)).min(1) }),
  loose('list-agents', { requestId, rescan: z.boolean().optional() }),
  loose('start-repository-clones', { requestId, sources: z.array(z.string().max(2048)).min(1).max(MAX_CLONE_SOURCES_PER_REQUEST), fullHistory: z.boolean().optional() }),
  loose('create-repository', { requestId, name: z.string().max(256) }),
  loose('cancel-repository-clone', { requestId, source: z.string().max(2048) }),
  loose('list-github-repos', { requestId }),
  loose('list-folders', { requestId, query: z.string().max(4096) }),
  loose('telegram-test', { requestId }),
  loose('mint-pairing-link', { requestId }),
  loose('request-hooks-report', { requestId }),
  loose('save-hook', { hook: z.record(z.string(), z.unknown()), requestId }),
  loose('delete-hook', { id: z.string(), requestId }),
] as const;

export const settingsServerVariants = [
  loose('hooks-report', {
    requestId,
    ts: optionalTimestamp,
    hooks: z.array(opaqueObject).optional(),
    builtinByAgent: z.array(AgentHookGroup).optional(),
    agentNotes: z.array(AgentNote).optional(),
    events: z.array(openObject({ name: z.string(), matcher: nullableString, description: z.string(), http: z.boolean().optional() })).optional(),
    projects: z.array(openObject({ id: z.string(), name: z.string(), agent: z.string() })).optional(),
    limits: openObject({ maxTimeoutSec: z.number().int().positive() }).optional(),
    error: optionalError,
  }),
  looseMutatingReply('save-hook-result', { requestId, ok: z.boolean(), error: optionalError, hook: opaqueObject.optional() }),
  looseCollection('agent-accounts', { requestId, accounts: AgentAccountStatuses, accountId: AgentAccountId.optional(), error: optionalError }),
  looseMutatingReply('agent-accounts-result', { requestId, ok: z.boolean(), accountId: AgentAccountId.optional(), error: optionalError }),
  looseMutatingReply('start-remote-setup-result', { requestId, ok: z.boolean(), error: optionalError, sessionId: z.string().optional(), sessionName: z.string().optional() }),
  looseMutatingReply('delete-hook-result', { requestId, ok: z.boolean(), error: optionalError, id: z.string().optional() }),
  looseCollection('hooks-updated', { count: z.number().int().nonnegative() }),
  loose('settings', { settings: opaqueObject, requestId }),
  looseMutatingReply('settings-error', { message: z.string(), requestId }),
  looseCollection('settings-updated', { settings: opaqueObject, requestId }),
  loose('agents-listed', {
    requestId,
    agents: z.array(openObject({ id: z.string(), label: z.string(), resolvable: z.boolean().nullable(), hidden: z.boolean().optional() })),
    scanning: z.boolean().optional(),
  }),
  loose('repo-roots-scanned', {
    requestId,
    directories: z.array(openObject({
      root: z.string(),
      projects: z.array(openObject({ name: z.string(), path: z.string(), isGit: z.boolean().optional(), hasCommits: z.boolean().optional(), lastActivityMs: z.number().optional(), repositoryKey: GithubRepositoryKey.optional().catch(undefined) })),
    })),
    suggestions: z.array(openObject({ path: z.string(), label: z.string(), gitRepoCount: z.number().int().nonnegative() })).optional(),
    error: z.string().optional(),
  }),
  looseCollection('repository-clones', { jobs: RepositoryCloneJobs.optional() }),
  looseMutatingReply('repository-clones-result', { requestId, error: optionalError }),
  looseMutatingReply('create-repository-result', { requestId, error: optionalError }),
  loose('folders-listed', { requestId, folder: z.string(), entries: z.array(z.object({ name: z.string(), path: z.string(), isGit: z.boolean() })), error: optionalError }),
  loose('github-repos-listed', {
    requestId,
    source: z.enum(['gh', 'connection', 'token', 'none']),
    repos: z.array(z.object({ fullName: z.string(), cloneUrl: z.string(), isPrivate: z.boolean(), pushedAt: z.string().nullable() })),
    error: optionalError,
  }),
  loose('pairing-link-minted', { requestId, ok: z.boolean(), url: z.string().optional(), error: optionalError }),
  loose('telegram-test-result', { requestId, ok: z.boolean(), error: optionalError, telegramDelivery: TelegramDeliveryStatus.nullable() }),
] as const;
