import { z } from 'zod';

import type { CatalogModel, ConfiguredDefault, ModelOption, ModelSelection } from './contracts/agent-models.ts';
import { isRecord } from './coerce.ts';

export const EFFORT_OPTION_ID = 'effort';
export const SAFE_LAUNCH_ARGUMENT_PATTERN = /^[A-Za-z0-9._:/[\]-]+$/;

const CLAUDE_DEFAULT_POINTER = 'default';
const CODEX_HIDDEN_VISIBILITY = 'hide';
const EFFORT_LABEL = 'Effort';

function trimmedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(trimmedText).filter((text): text is string => text !== null);
}

function effortOption(choices: string[], defaultChoice: string | null): ModelOption[] {
  if (choices.length === 0) return [];
  return [{ id: EFFORT_OPTION_ID, label: EFFORT_LABEL, choices, defaultChoice: defaultChoice !== null && choices.includes(defaultChoice) ? defaultChoice : null }];
}

function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function claudeInitializeModels(streamJsonOutput: string): unknown[] | null {
  for (const line of streamJsonOutput.split(/\r?\n/)) {
    const message = parseJsonLine(line);
    if (!isRecord(message) || message.type !== 'control_response' || !isRecord(message.response)) continue;
    const initialize = message.response.response;
    if (isRecord(initialize) && Array.isArray(initialize.models)) return initialize.models;
  }
  return null;
}

function addClaudeEntry(modelsById: Map<string, CatalogModel>, defaultIds: Set<string>, entry: unknown): void {
  if (!isRecord(entry)) return;
  const alias = trimmedText(entry.value);
  if (alias === null) return;
  const id = trimmedText(entry.resolvedModel) ?? alias;
  if (alias === CLAUDE_DEFAULT_POINTER) {
    defaultIds.add(id);
    return;
  }
  const existing = modelsById.get(id);
  if (existing) {
    if (alias !== id && !existing.aliases.includes(alias)) existing.aliases.push(alias);
    return;
  }
  const efforts = entry.supportsEffort === true ? textList(entry.supportedEffortLevels) : [];
  modelsById.set(id, {
    id,
    label: trimmedText(entry.displayName) ?? id,
    aliases: alias === id ? [] : [alias],
    isDefault: false,
    options: effortOption(efforts, null),
  });
}

function parseClaudeInitialize(streamJsonOutput: string): CatalogModel[] | null {
  const entries = claudeInitializeModels(streamJsonOutput);
  if (entries === null) return null;
  const modelsById = new Map<string, CatalogModel>();
  const defaultIds = new Set<string>();
  for (const entry of entries) addClaudeEntry(modelsById, defaultIds, entry);
  return [...modelsById.values()].map((model) => ({ ...model, isDefault: defaultIds.has(model.id) }));
}

function codexModel(entry: unknown): CatalogModel | null {
  if (!isRecord(entry) || entry.visibility === CODEX_HIDDEN_VISIBILITY) return null;
  const id = trimmedText(entry.slug);
  if (id === null) return null;
  const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
  const efforts = levels.map((level) => (isRecord(level) ? trimmedText(level.effort) : null)).filter((effort): effort is string => effort !== null);
  return { id, label: trimmedText(entry.display_name) ?? id, aliases: [], isDefault: false, options: effortOption(efforts, trimmedText(entry.default_reasoning_level)) };
}

function parseCodexModels(debugModelsOutput: string): CatalogModel[] | null {
  const parsed = parseJsonLine(debugModelsOutput);
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) return null;
  const listedModels = parsed.models.map(codexModel).filter((model): model is CatalogModel => model !== null);
  return listedModels.map((model, index) => ({ ...model, isDefault: index === 0 }));
}

const TOML_STRING_KEY = /^([A-Za-z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/;

const NO_CONFIGURED_DEFAULT: ConfiguredDefault = { model: null, effort: null };
export const CONTEXT_WINDOW_SUFFIX = /\[[^\]]+\]$/;

function namesOf(model: CatalogModel): string[] {
  return [model.id, ...model.aliases];
}

function configuredModelOf(models: CatalogModel[], configuredModel: string | null): CatalogModel | null {
  if (configuredModel === null) return models.find((model) => model.isDefault) ?? null;
  const candidates = [configuredModel, configuredModel.replace(CONTEXT_WINDOW_SUFFIX, '')];
  return models.find((model) => namesOf(model).some((name) => candidates.includes(name))) ?? null;
}

function listedEffortOf(model: CatalogModel, effort: string | null): string | null {
  const choices = model.options.find((option) => option.id === EFFORT_OPTION_ID)?.choices ?? [];
  return effort !== null && choices.includes(effort) ? effort : null;
}

function resolvedConfiguredDefault(models: CatalogModel[], configuredModel: string | null, effortFor: (model: CatalogModel) => string | null): ConfiguredDefault {
  const model = configuredModelOf(models, configuredModel);
  if (model === null) return NO_CONFIGURED_DEFAULT;
  const effort = listedEffortOf(model, effortFor(model));
  if (configuredModel === null && effort === null) return NO_CONFIGURED_DEFAULT;
  return { model: model.id, effort };
}

function claudeConfiguredDefault(settingsJson: string, models: CatalogModel[]): ConfiguredDefault | undefined {
  const settings = parseJsonLine(settingsJson);
  if (!isRecord(settings)) return undefined;
  const settingsByModel = isRecord(settings.modelSettings) ? settings.modelSettings : {};
  const modelEffort = (model: CatalogModel) => {
    const modelSettings = namesOf(model).map((name) => settingsByModel[name]).find(isRecord);
    return modelSettings ? trimmedText(modelSettings.effortLevel) : null;
  };
  return resolvedConfiguredDefault(models, trimmedText(settings.model), modelEffort);
}

function codexConfiguredDefault(configToml: string, models: CatalogModel[]): ConfiguredDefault {
  const topLevel = new Map<string, string>();
  for (const rawLine of configToml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) break;
    const keyValue = TOML_STRING_KEY.exec(line);
    if (keyValue) topLevel.set(keyValue[1], keyValue[2] ?? keyValue[3]);
  }
  const effort = trimmedText(topLevel.get('model_reasoning_effort'));
  return resolvedConfiguredDefault(models, trimmedText(topLevel.get('model')), () => effort);
}

const ANTIGRAVITY_MODEL_ROW = /^(\S+)\t(.+)$/;

function parseAntigravityModels(modelsOutput: string): CatalogModel[] | null {
  const lines = modelsOutput.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const models = lines.flatMap((line) => {
    const match = ANTIGRAVITY_MODEL_ROW.exec(line);
    if (!match || !SAFE_LAUNCH_ARGUMENT_PATTERN.test(match[1])) return [];
    return [{ id: match[1], label: match[2].trim(), aliases: [], isDefault: false, options: [] }];
  });
  if (models.length === 0 && lines.length > 0) return null;
  return models;
}

const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PI_LEVELS_A_MODEL_MUST_NAME = ['xhigh', 'max'];
const OPENROUTER_VARIANT_SUFFIX = /:[^:/]+$/;

const PiModelListReply = z.object({ command: z.literal('get_available_models'), success: z.literal(true), data: z.object({ models: z.array(z.unknown()) }) });
const PiModel = z.object({
  id: z.string().regex(SAFE_LAUNCH_ARGUMENT_PATTERN),
  provider: z.literal('openrouter'),
  reasoning: z.boolean(),
  thinkingLevelMap: z.record(z.string(), z.unknown()).nullish(),
});

function piThinkingLevelsOf({ reasoning, thinkingLevelMap }: z.infer<typeof PiModel>): string[] {
  if (!reasoning) return [];
  return PI_THINKING_LEVELS.filter((level) => {
    const providerLevel = thinkingLevelMap?.[level];
    return providerLevel !== null && (providerLevel !== undefined || !PI_LEVELS_A_MODEL_MUST_NAME.includes(level));
  });
}

function parsePiModels(rpcOutput: string): CatalogModel[] | null {
  const [reply] = rpcOutput.split(/\r?\n/).flatMap((line) => PiModelListReply.safeParse(parseJsonLine(line)).data ?? []);
  if (!reply) return null;
  const listed = reply.data.models.flatMap((model) => PiModel.safeParse(model).data ?? []);
  const listedIds = new Set(listed.map(({ id }) => id));
  const plainIdOf = (id: string) => {
    const plainId = id.replace(OPENROUTER_VARIANT_SUFFIX, '');
    return listedIds.has(plainId) ? plainId : id;
  };
  const variantsByPlainId = new Map<string, string[]>();
  for (const { id } of listed) {
    const plainId = plainIdOf(id);
    if (plainId !== id) variantsByPlainId.set(plainId, [...(variantsByPlainId.get(plainId) ?? []), id]);
  }
  return listed
    .filter(({ id }) => plainIdOf(id) === id)
    .map((model) => ({ id: model.id, label: model.id, aliases: variantsByPlainId.get(model.id) ?? [], isDefault: false, options: effortOption(piThinkingLevelsOf(model), null) }));
}

function optionValue(selection: ModelSelection, optionId: string): string | null {
  return selection.options.find((option) => option.id === optionId)?.value ?? null;
}

type FlagBuilder = (model: string | null, effort: string | null) => string[];

const FLAGS_BY_AGENT: Readonly<Record<string, FlagBuilder>> = Object.freeze({
  'claude-code': (model, effort) => [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])],
  codex: (model, effort) => [...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : [])],
  antigravity: (model) => (model ? ['--model', model] : []),
  pi: (model, effort) => [...(model ? ['--model', `openrouter/${model}`] : []), ...(effort ? ['--thinking', effort] : [])],
});

function selectionArgs(selection: ModelSelection | null): string[] {
  if (selection === null) return [];
  const buildFlags = FLAGS_BY_AGENT[selection.agent];
  if (!buildFlags) return [];
  return buildFlags(selection.model, optionValue(selection, EFFORT_OPTION_ID));
}

function unsafeLaunchValueOf(selections: readonly ModelSelection[]): string | null {
  const commandLineSelections = selections.filter((selection) => selection.agent in FLAGS_BY_AGENT);
  const launchValues = commandLineSelections.flatMap((selection) => [...(selection.model === null ? [] : [selection.model]), ...selection.options.map((option) => option.value)]);
  return launchValues.find((value) => !SAFE_LAUNCH_ARGUMENT_PATTERN.test(value)) ?? null;
}

function launchArgsFor(agent: string, setup: ModelSelection | null): string[] {
  return setup?.agent === agent ? selectionArgs(setup) : [];
}

function cleanHomeArgs(agent: string, isCleanHome: boolean): string[] {
  if (!isCleanHome || agent !== 'claude-code') return [];
  return ['--setting-sources', 'project,local'];
}

function choiceSelection(agent: string, choice: { model?: string | null; effort?: string | null } | null | undefined): ModelSelection | null {
  const model = trimmedText(choice?.model);
  const effort = trimmedText(choice?.effort);
  if (model === null && effort === null) return null;
  return { agent, model, options: effort === null ? [] : [{ id: EFFORT_OPTION_ID, value: effort }] };
}

export { choiceSelection, claudeConfiguredDefault, codexConfiguredDefault, cleanHomeArgs, launchArgsFor, parseAntigravityModels, parseClaudeInitialize, parseCodexModels, parsePiModels, selectionArgs, unsafeLaunchValueOf };
