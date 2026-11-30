import { AgentModelCatalog, type AgentSetup, type ModelSelection } from '#shared/contracts/agent-models.ts';
import { agentsWithModels, configuredSetup, defaultSetup } from '../arena/lineup-core.ts';
import switchSessionModelAction, { switchModelFailureText } from '../state/actions/switch-session-model.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { findSessionUi } from './card-registry.ts';
import { showSwitchModelDialog } from './SwitchModelDialog.tsx';

const modelSelectionBySessionId = new Map<string, ModelSelection | null>();
const accountIdBySessionId = new Map<string, string | null>();
const workingDirectoryBySessionId = new Map<string, string>();

function currentCatalog(): AgentModelCatalog | null {
  const parsed = AgentModelCatalog.safeParse(settingsPayloadSnapshot().agentModels);
  return parsed.success ? parsed.data : null;
}

function catalogListing(agent: string | null): AgentModelCatalog | null {
  const catalog = currentCatalog();
  if (catalog === null || agent === null || !agentsWithModels(catalog).includes(agent)) return null;
  return catalog;
}

export function canSwitchSessionModel(sessionId: string): boolean {
  const ui = findSessionUi(sessionId);
  return ui !== undefined && ui.card.dataset.ephemeral === undefined && catalogListing(ui.agent ?? null) !== null;
}

export function setSessionModelSelection(sessionId: string, modelSelection: ModelSelection | null): void {
  modelSelectionBySessionId.set(sessionId, modelSelection);
}

export function setSessionAccountId(sessionId: string, accountId: string | null): void {
  accountIdBySessionId.set(sessionId, accountId);
}

export function setSessionWorkingDirectory(sessionId: string, workingDirectory: string | null | undefined): void {
  if (!workingDirectory) return;
  workingDirectoryBySessionId.set(sessionId, workingDirectory);
}

export function sessionWorkingDirectoryOf(sessionId: string): string | null {
  return workingDirectoryBySessionId.get(sessionId) ?? null;
}

export function sessionAccountIdOf(sessionId: string): string | null {
  return accountIdBySessionId.get(sessionId) ?? null;
}

export function sessionModelSelectionOf(sessionId: string): ModelSelection | null {
  return modelSelectionBySessionId.get(sessionId) ?? null;
}

export function resetSessionModelSelections(rows: readonly { id: string; modelSelection?: ModelSelection | null; accountId?: string | null; workingDirectory?: string | null }[]): void {
  modelSelectionBySessionId.clear();
  accountIdBySessionId.clear();
  workingDirectoryBySessionId.clear();
  for (const row of rows) {
    setSessionWorkingDirectory(row.id, row.workingDirectory);
    setSessionModelSelection(row.id, row.modelSelection ?? null);
    setSessionAccountId(row.id, row.accountId ?? null);
  }
}

function shownSetupOf(catalog: AgentModelCatalog, agent: string, selection: ModelSelection | null): AgentSetup {
  if (selection && selection.agent === agent) return { ...selection, instructions: '' };
  return configuredSetup(catalog, agent) ?? defaultSetup(catalog, agent);
}

function selectionOf({ instructions: _instructions, ...selection }: AgentSetup): ModelSelection {
  return selection;
}

export function switchableSetupOf(sessionId: string): { catalog: AgentModelCatalog; setup: AgentSetup } | null {
  const agent = findSessionUi(sessionId)?.agent ?? null;
  const catalog = catalogListing(agent);
  if (catalog === null || agent === null) return null;
  return { catalog, setup: shownSetupOf(catalog, agent, modelSelectionBySessionId.get(sessionId) ?? null) };
}

export function switchSessionModel(sessionId: string, setup: AgentSetup): Promise<string | null> {
  return switchSessionModelAction({ id: sessionId, setup: selectionOf(setup) })
    .then((result) => (result.ok ? null : switchModelFailureText(result.error.message, result.refusedReply)));
}

export function openSwitchModelDialog(sessionId: string): void {
  const switchable = switchableSetupOf(sessionId);
  if (switchable === null) return;
  showSwitchModelDialog({ ...switchable, switchModel: (setup) => switchSessionModel(sessionId, setup) });
}
