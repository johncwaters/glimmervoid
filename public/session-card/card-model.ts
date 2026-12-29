import { AgentModelCatalog, type AgentSetup, type ModelSelection } from '#shared/contracts/agent-models.ts';
import { recentModelsFor } from '#shared/start-picks-core.ts';
import { agentsWithModels, configuredSetup, defaultSetup } from '../agent-setup-core.ts';
import { serverOfSession } from '../control-ws.ts';
import { inNameOrder } from '../machines/machines-core.ts';
import { HOME_SERVER } from '../server-url.ts';
import { listStartPicks } from '../state/actions/add-session.ts';
import switchSessionModelAction, { switchModelFailureText } from '../state/actions/switch-session-model.ts';
import { transferSessionToDevice } from './card-transfer.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { findSessionUi } from './card-registry.ts';
import { deviceOptionsOf } from './switch-model-core.ts';
import { showSwitchModelDialog } from './SwitchModelDialog.tsx';

const modelSelectionBySessionId = new Map<string, ModelSelection | null>();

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

export function resetSessionModelSelections(rows: readonly { id: string; modelSelection?: ModelSelection | null }[]): void {
  for (const sessionId of [...modelSelectionBySessionId.keys()]) if (serverOfSession(sessionId) === HOME_SERVER) modelSelectionBySessionId.delete(sessionId);
  for (const row of rows) setSessionModelSelection(row.id, row.modelSelection ?? null);
}

function shownSetupOf(catalog: AgentModelCatalog, agent: string, selection: ModelSelection | null): AgentSetup {
  if (selection && selection.agent === agent) return { ...selection, instructions: '' };
  return configuredSetup(catalog, agent) ?? defaultSetup(catalog, agent);
}

function selectionOf({ instructions: _instructions, ...selection }: AgentSetup): ModelSelection {
  return selection;
}

function switchableSetupOf(sessionId: string): { catalog: AgentModelCatalog; setup: AgentSetup } | null {
  const agent = findSessionUi(sessionId)?.agent ?? null;
  const catalog = catalogListing(agent);
  if (catalog === null || agent === null) return null;
  return { catalog, setup: shownSetupOf(catalog, agent, modelSelectionBySessionId.get(sessionId) ?? null) };
}

function switchSessionModel(sessionId: string, setup: AgentSetup): Promise<string | null> {
  return switchSessionModelAction({ id: sessionId, setup: selectionOf(setup) })
    .then((result) => (result.ok ? null : switchModelFailureText(result.error.message, result.refusedReply)));
}

async function loadRecentModels(agent: string, server = HOME_SERVER): Promise<readonly string[]> {
  const reply = await listStartPicks(server).catch(() => null);
  return reply?.type === 'start-picks' ? recentModelsFor(reply.picks, agent) : [];
}

export function openSwitchModelDialog(sessionId: string): void {
  const switchable = switchableSetupOf(sessionId);
  if (switchable === null) return;
  const currentServer = serverOfSession(sessionId);
  const machines = inNameOrder(linkedMachines()).map(({ machine }) => machine);
  const devices = deviceOptionsOf(currentServer, machines);
  const label = findSessionUi(sessionId)?.card.dataset.session;
  showSwitchModelDialog({
    ...switchable,
    currentServer,
    devices,
    loadRecentModels: () => loadRecentModels(switchable.setup.agent, currentServer),
    switchModel: (setup) => switchSessionModel(sessionId, setup),
    moveSession: (targetServer, setup) => transferSessionToDevice({ sessionId, targetServer, setup: selectionOf(setup), label }),
  });
}
