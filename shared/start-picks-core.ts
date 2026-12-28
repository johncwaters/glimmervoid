import { EFFORT_OPTION_ID } from './agent-models-core.ts';
import type { AgentModelCatalog, ConfiguredDefault, ModelSelection } from './contracts/agent-models.ts';
import { MAX_RECENT_MODELS } from './contracts/start-picks.ts';
import type { StartPicks } from './contracts/start-picks.ts';

const MAX_REMEMBERED_STARTS = 50;

export function emptyStartPicks(): StartPicks {
  return { version: 3, agentByPath: {}, selectionByAgent: {}, recentModelsByAgent: {} };
}

export type RememberedStart = { path: string | null; agentId: string; selection: ModelSelection | null; configuredAtPick: ConfiguredDefault | null };

function withAgentForPath(picks: StartPicks, path: string | null, agentId: string, nowMs: number): StartPicks['agentByPath'] {
  if (path === null) return picks.agentByPath;
  const newestFirst = Object.entries({ ...picks.agentByPath, [path]: { agentId, startedAtMs: nowMs } })
    .sort(([, first], [, second]) => second.startedAtMs - first.startedAtMs)
    .slice(0, MAX_REMEMBERED_STARTS);
  return Object.fromEntries(newestFirst);
}

function withSelectionForAgent(picks: StartPicks, start: RememberedStart, nowMs: number): StartPicks['selectionByAgent'] {
  const { selection, configuredAtPick } = start;
  if (selection === null) return picks.selectionByAgent;
  return { ...picks.selectionByAgent, [selection.agent]: { selection, pickedAtMs: nowMs, configuredAtPick } };
}

export function recentModelsFor(picks: StartPicks, agentId: string): readonly string[] {
  return picks.recentModelsByAgent[agentId] ?? [];
}

export function withRecentModel(picks: StartPicks, selection: ModelSelection | null): StartPicks {
  if (selection === null || selection.model === null) return picks;
  const { agent, model } = selection;
  const newestFirst = [model, ...recentModelsFor(picks, agent).filter((recent) => recent !== model)].slice(0, MAX_RECENT_MODELS);
  return { ...picks, recentModelsByAgent: { ...picks.recentModelsByAgent, [agent]: newestFirst } };
}

export function rememberStart(picks: StartPicks, start: RememberedStart, nowMs: number): StartPicks {
  return {
    ...withRecentModel(picks, start.selection),
    agentByPath: withAgentForPath(picks, start.path, start.agentId, nowMs),
    selectionByAgent: withSelectionForAgent(picks, start, nowMs),
  };
}

export function rememberedAgentFor(picks: StartPicks, path: string): string | null {
  return picks.agentByPath[path]?.agentId ?? null;
}

function listedModelsOf(catalog: AgentModelCatalog, selection: ModelSelection) {
  return catalog.agents.find((agentModels) => agentModels.agent === selection.agent)?.models ?? [];
}

function listedModelOf(catalog: AgentModelCatalog, selection: ModelSelection) {
  return listedModelsOf(catalog, selection).find((model) => model.id === selection.model || model.aliases.includes(selection.model ?? ''));
}

function isModelUnconfirmed(catalog: AgentModelCatalog, selection: ModelSelection): boolean {
  if (listedModelsOf(catalog, selection).length === 0) return true;
  return selection.model !== null && !listedModelOf(catalog, selection);
}

function withListedEffort(catalog: AgentModelCatalog, selection: ModelSelection): ModelSelection {
  const model = listedModelOf(catalog, selection);
  if (!model) return selection;
  const efforts = model.options.find((option) => option.id === EFFORT_OPTION_ID)?.choices ?? [];
  const options = selection.options.filter((option) => option.id !== EFFORT_OPTION_ID || efforts.includes(option.value));
  return { ...selection, options };
}

export function configuredDefaultOf(catalog: AgentModelCatalog, agentId: string): ConfiguredDefault | null {
  return catalog.agents.find((agentModels) => agentModels.agent === agentId)?.configuredDefault ?? null;
}

function sortedEntriesOf(configured: ConfiguredDefault): string {
  return JSON.stringify(Object.entries(configured).sort(([firstKey], [secondKey]) => firstKey.localeCompare(secondKey)));
}

function hasConfiguredDefaultChanged(atPick: ConfiguredDefault | null, current: ConfiguredDefault | null): boolean {
  if (current === null) return false;
  if (atPick === null) return true;
  return sortedEntriesOf(atPick) !== sortedEntriesOf(current);
}

export function rememberedSelectionFor(picks: StartPicks, agentId: string, catalog: AgentModelCatalog): ModelSelection | null {
  const remembered = picks.selectionByAgent[agentId];
  if (!remembered || remembered.selection.agent !== agentId) return null;
  if (hasConfiguredDefaultChanged(remembered.configuredAtPick, configuredDefaultOf(catalog, agentId))) return null;
  const { selection } = remembered;
  if (isModelUnconfirmed(catalog, selection)) return null;
  return withListedEffort(catalog, selection);
}
