import { z } from 'zod';
import { EFFORT_OPTION_ID, SAFE_LAUNCH_ARGUMENT_PATTERN } from '../agent-models-core.ts';
import { isRecord } from '../coerce.ts';

export const CATALOG_AGENT_IDS = ['claude-code', 'codex', 'kimi', 'opencode', 'pi', 'antigravity'] as const;
export const CatalogAgentId = z.enum(CATALOG_AGENT_IDS);
export type CatalogAgentId = z.infer<typeof CatalogAgentId>;

export { EFFORT_OPTION_ID, SAFE_LAUNCH_ARGUMENT_PATTERN };

export const AgentHomeKind = z.enum(['operator', 'clean']);
export type AgentHomeKind = z.infer<typeof AgentHomeKind>;
export const CLEAN_HOME_AGENT_IDS: readonly string[] = ['claude-code', 'codex', 'kimi'];

export const ModelOption = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  choices: z.array(z.string().min(1)).min(1),
  defaultChoice: z.string().min(1).nullable(),
});
export type ModelOption = z.infer<typeof ModelOption>;

export const CatalogModel = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  isDefault: z.boolean(),
  options: z.array(ModelOption),
});
export type CatalogModel = z.infer<typeof CatalogModel>;

export const ConfiguredDefault = z.strictObject({ model: z.string().nullable(), effort: z.string().nullable() });
export type ConfiguredDefault = z.infer<typeof ConfiguredDefault>;

const RETIRED_PROVIDER = 'openrouter';

export const AgentModels = z.strictObject({
  agent: CatalogAgentId,
  models: z.array(CatalogModel),
  configuredDefault: ConfiguredDefault.optional(),
  error: z.string().nullable(),
  checkedAt: z.number().nullable(),
});
export type AgentModels = z.infer<typeof AgentModels>;

function withoutRetiredCatalog(raw: unknown): unknown {
  if (!isRecord(raw) || !(RETIRED_PROVIDER in raw)) return raw;
  const { [RETIRED_PROVIDER]: _retiredModels, ...catalog } = raw;
  return catalog;
}

export const AgentModelCatalog = z.preprocess(withoutRetiredCatalog, z.strictObject({
  agents: z.array(AgentModels),
}));
export type AgentModelCatalog = z.infer<typeof AgentModelCatalog>;

const ModelOptionValue = z.strictObject({ id: z.string().min(1), value: z.string().min(1) });

export function runsOnRetiredProvider(raw: unknown): boolean {
  return isRecord(raw) && raw.provider === RETIRED_PROVIDER;
}

function withoutProvider(raw: unknown): unknown {
  if (!isRecord(raw) || !('provider' in raw)) return raw;
  const { provider: _provider, ...selection } = raw;
  return selection;
}

function withoutRetiredModel(raw: unknown): unknown {
  if (!isRecord(raw) || !runsOnRetiredProvider(raw)) return withoutProvider(raw);
  return withoutProvider({ ...raw, model: null, options: [] });
}

const SelectionFields = z.strictObject({
  agent: z.string().min(1),
  model: z.string().min(1).nullable(),
  options: z.array(ModelOptionValue),
});
const SetupFields = SelectionFields.extend({ instructions: z.string().max(4000) });

export const ModelSelection = z.preprocess(withoutRetiredModel, SelectionFields);
export type ModelSelection = z.infer<typeof ModelSelection>;

export const AgentSetup = z.preprocess(withoutRetiredModel, SetupFields);
export type AgentSetup = z.infer<typeof AgentSetup>;

function withoutNativeProvider(raw: unknown): unknown {
  return runsOnRetiredProvider(raw) ? raw : withoutProvider(raw);
}

export const RecordedAgentSetup = z.preprocess(withoutNativeProvider, SetupFields.extend({ provider: z.literal(RETIRED_PROVIDER).optional() }));
export type RecordedAgentSetup = z.infer<typeof RecordedAgentSetup>;

export const DEFAULT_MODELS = Object.freeze({
  taskTitleRefiner: 'haiku',
  communityJudge: 'haiku',
  questionManager: 'haiku',
  loginRefresh: 'haiku',
  siteCapture: 'sonnet',
  boardHabits: 'sonnet',
  studioDirector: 'sonnet',
});
