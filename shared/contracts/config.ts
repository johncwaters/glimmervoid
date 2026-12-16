import path from 'node:path';
import { z } from 'zod';
import { DONE_MEANS_MAX_LINES, ParentLink, SnoozeCause, TaskTitle } from './session.ts';
import { SessionPrLinks } from './my-prs.ts';
import { BranchGcControlSettings,
  createBrowserConfig, optionalBoolean, optionalLooseObject, WorktreeControlSettings,
  TelemetryFileSettings, VaultFileSettings,
} from './browser-config.ts';
import { WorkflowsSettingsUpdate } from './workflows.ts';
import { isLinkUrlSafe } from './watcher-link.ts';
import { AgentHomeKind, AgentSetup, runsOnRetiredProvider } from './agent-models.ts';
import { isRecord } from '../coerce.ts';
import { AGENT_ID_RE, AGENT_ID_SHAPE_MESSAGE, AgentCliDeclaration, AgentCliDeclarations } from './agent-cli.ts';
import { AgentAccountDefaults, AgentAccountId, AgentAccounts, AgentLocalAccountLabels, LaneAccounts } from './agent-accounts.ts';
import { GitObjectSha, RaceId } from './race.ts';
import type { BranchGcFileSettings as BranchGcFileSettingsSchema, WorktreeFileSettings } from './browser-config.ts';

export {
  BranchGcFileSettings,
} from './browser-config.ts';

export const BrowserConfig = createBrowserConfig(path.isAbsolute);
const BROWSER_CONFIG_SHAPE = BrowserConfig.shape;
export const ConfigUpdate = z.object({
  ...BROWSER_CONFIG_SHAPE,
  branchGc: BranchGcControlSettings,
  worktree: WorktreeControlSettings,
  shareCommitProvenance: optionalBoolean('shareCommitProvenance'),
  workflows: WorkflowsSettingsUpdate.optional(),
}).omit({ port: true }).strict();
export const SHELL_AGENT_ID = 'shell';
export const BUILTIN_AGENT_IDS = Object.freeze(['claude-code', 'codex', 'gemini', 'grok', 'kimi', 'qwen', 'copilot', 'opencode', 'pi', 'antigravity', 'goose', 'cursor', SHELL_AGENT_ID] as const);

const GIT_BRANCH_FORBIDDEN_PUNCTUATION_RE = /[~^:?*[\\]/;
const GIT_BRANCH_FORBIDDEN_SEQUENCES = ['..', '@{', '//'];

function isControlOrSpaceCharacter(character: string): boolean {
  const codePoint = character.charCodeAt(0);
  return codePoint <= 0x20 || codePoint === 0x7f;
}

function isGitBranchName(name: string): boolean {
  if (name === '' || name === '@' || name === 'HEAD') return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (GIT_BRANCH_FORBIDDEN_SEQUENCES.some((sequence) => name.includes(sequence))) return false;
  if (GIT_BRANCH_FORBIDDEN_PUNCTUATION_RE.test(name) || [...name].some(isControlOrSpaceCharacter)) return false;
  return name.split('/').every((component) => !component.startsWith('.') && !component.endsWith('.lock'));
}

export { AGENT_ID_SHAPE_MESSAGE };
export const CustomAgentDeclaration = AgentCliDeclaration;
const CustomAgentDeclarations = AgentCliDeclarations;

export const TaskTitleSources = z.object({
  customTitle: TaskTitle.nullable().optional(),
  pendingPromptTitle: TaskTitle.nullable().optional(),
  refinedTitle: TaskTitle.nullable().optional(),
  aiTitle: TaskTitle.nullable().optional(),
  oscTitle: TaskTitle.nullable().optional(),
  promptTitle: TaskTitle.nullable().optional(),
}).strict();

export const TASK_TITLE_SOURCE_PRIORITY = ['customTitle', 'pendingPromptTitle', 'refinedTitle', 'aiTitle', 'oscTitle', 'promptTitle'] as const;

export const PersistedTaskTitle = z.object({
  taskTitle: TaskTitle.min(1),
  isCustom: z.boolean(),
  sources: TaskTitleSources,
}).strict().refine(({ taskTitle, isCustom, sources }) => {
  const source = TASK_TITLE_SOURCE_PRIORITY.find((candidate) => sources[candidate]?.trim());
  if (!source) return false;
  return sources[source]?.replace(/\s+/g, ' ').trim() === taskTitle && isCustom === (source === 'customTitle');
});

const PersistedAgentDoneLine = z.object({ text: z.string().min(1), command: z.string().min(1) });

function readablePersistedDoneLines(lines: unknown[]): z.infer<typeof PersistedAgentDoneLine>[] {
  return lines.flatMap((line) => {
    const parsed = PersistedAgentDoneLine.safeParse(line);
    return parsed.success ? [parsed.data] : [];
  }).slice(0, DONE_MEANS_MAX_LINES);
}

export const RESUME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const ResumeSessionId = z.string({ error: 'projects[].resumeSessionId must be a string' })
  .regex(RESUME_ID_RE, { error: 'projects[].resumeSessionId must be a valid conversation id' });

function withoutUnresumableConversation(raw: unknown): unknown {
  if (!isRecord(raw) || raw.agent !== 'codex' || !runsOnRetiredProvider(raw.agentSetup)) return raw;
  const { resumeSessionId: _unresumableConversation, ...project } = raw;
  return project;
}

export const ProjectConfig = z.preprocess(withoutUnresumableConversation, z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  customTitle: TaskTitle.optional(),
  taskTitleState: PersistedTaskTitle.optional().catch(undefined),
  prLinks: SessionPrLinks.optional().catch(undefined),
  path: z.string(),
  repos: z.array(z.string()).min(2).optional(),
  baseBranch: z.string().refine(isGitBranchName, { error: 'projects[].baseBranch must be a git branch name' }).optional(),
  agent: z.string({ error: 'projects[].agent must be a string' }).regex(AGENT_ID_RE, { error: `projects[].agent must be ${AGENT_ID_SHAPE_MESSAGE}` }).optional(),
  resumeSessionId: ResumeSessionId.nullable().optional(),
  codexBypassHookTrust: z.boolean().optional(),
  dangerouslySkipPermissions: z.boolean({ error: 'projects[].dangerouslySkipPermissions must be a boolean' }).optional(),
  saneYolo: z.boolean({ error: 'projects[].saneYolo must be a boolean' }).optional(),
  agentSetup: AgentSetup.optional(),
  agentHome: AgentHomeKind.optional(),
  accountId: AgentAccountId.optional(),
  raceId: RaceId.optional(),
  startSha: GitObjectSha.optional(),
  isStartPinned: z.boolean().optional(),
  parent: ParentLink.optional().catch(undefined),
  isDoneMeansOff: z.boolean().optional(),
  snoozeCause: SnoozeCause.nullable().optional().catch(undefined),
  agentDoneLines: z.array(z.unknown()).transform(readablePersistedDoneLines).optional().catch(undefined),
}).passthrough());
function keepingUnknownKeys(schema: z.core.$ZodType): z.core.$ZodType {
  if (schema instanceof z.ZodOptional) return z.optional(keepingUnknownKeys(schema.unwrap()));
  if (schema instanceof z.ZodNullable) return z.nullable(keepingUnknownKeys(schema.unwrap()));
  if (!(schema instanceof z.ZodObject)) return schema;
  const innerShape = Object.fromEntries(Object.entries(schema.shape).map(([key, innerSchema]) => [key, keepingUnknownKeys(innerSchema)]));
  return schema.safeExtend(innerShape).loose();
}

const FILE_BLOCKS_KEEPING_UNKNOWN_KEYS = Object.fromEntries(
  Object.entries(BROWSER_CONFIG_SHAPE).map(([key, schema]) => [key, keepingUnknownKeys(schema)]),
) as typeof BROWSER_CONFIG_SHAPE;
const FILE_CONFIG_SHAPE = {
  ...FILE_BLOCKS_KEEPING_UNKNOWN_KEYS,
  branchGc: optionalLooseObject('branchGc'),
  teamReview: optionalLooseObject('teamReview'),
  posthog: optionalLooseObject('posthog'),
  usage: optionalLooseObject('usage'),
  telegram: optionalLooseObject('telegram'),
  slack: optionalLooseObject('slack'),
  sessionReview: optionalLooseObject('sessionReview'),
  planGate: optionalLooseObject('planGate'),
  agentRules: optionalLooseObject('agentRules'),
  reactions: optionalLooseObject('reactions'),
  workflows: optionalLooseObject('workflows'),
  prFlows: optionalLooseObject('prFlows'),
  packs: z.array(z.string({ error: 'packs must list pack directory paths' }).min(1, { error: 'packs must list pack directory paths' }), { error: 'packs must be an array of pack directory paths' }).optional(),
  guardrails: optionalLooseObject('guardrails'),
  verification: optionalLooseObject('verification'),
  sessionSandbox: optionalBoolean('sessionSandbox'),
  telemetry: TelemetryFileSettings,
  customAgents: CustomAgentDeclarations.optional(),
  agentAccounts: AgentAccounts.optional(),
  agentAccountDefaults: AgentAccountDefaults.optional(),
  agentLocalAccountLabels: AgentLocalAccountLabels.optional(),
  laneAccounts: LaneAccounts.optional(),
};
export const Config = z.object({
  ...FILE_CONFIG_SHAPE,
  shareCommitProvenance: optionalBoolean('shareCommitProvenance'),
  hooks: z.unknown().optional(),
  remote: z.object({
    port: z.number().int().min(1).max(65535).nullable().optional(),
    publicHost: z.string().optional(),
    allowedOrigins: z.array(z.string()).optional(),
    ownerLogin: z.string().optional(),
    doormanUrl: z.string().refine(isLinkUrlSafe, { error: 'remote.doormanUrl must use https, or http only for this machine' }).optional(),
  }).passthrough().optional(),
  vault: VaultFileSettings,
  projects: z.array(ProjectConfig),
}).passthrough();

export const CONFIG_BLOCK_KEYS = Object.freeze([
  'taskTitle', 'branchGc', 'github', 'lanes', 'teamReview', 'posthog', 'usage', 'telegram',
  'telemetry', 'vault', 'workflows', 'worktree', 'loopGuard', 'slack', 'sessionReview', 'planGate', 'agentRules', 'reactions',
]);
export const CONFIG_SCALAR_KEYS = Object.freeze(Object.keys(BROWSER_CONFIG_SHAPE).filter((key) => {
  if (CONFIG_BLOCK_KEYS.includes(key)) return false;
  return key !== 'port' && key !== 'repoRoots';
}));
export const RUNTIME_CONFIG_SCALAR_KEYS = Object.freeze([
  ...CONFIG_SCALAR_KEYS,
  'shareCommitProvenance',
]);
export const HIDDEN_CONFIG_KEYS = Object.freeze([
  'shareCommitProvenance',
  'hooks',
  'remote',
  'projects',
]);

export function configIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message || 'settings are invalid';
}

export type BranchGcFileSettings = z.infer<typeof BranchGcFileSettingsSchema>;
export type Config = z.infer<typeof Config>;
export type BrowserConfig = z.infer<typeof BrowserConfig>;
export type ConfigUpdate = z.infer<typeof ConfigUpdate>;
export type WorktreeSettings = z.infer<typeof WorktreeFileSettings>;
export type ProjectConfig = z.infer<typeof ProjectConfig>;
export type CustomAgentDeclaration = z.infer<typeof CustomAgentDeclaration>;
export type TaskTitleSources = z.infer<typeof TaskTitleSources>;
export type PersistedTaskTitle = z.infer<typeof PersistedTaskTitle>;
