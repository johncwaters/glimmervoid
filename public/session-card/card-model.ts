import { AgentModelCatalog, type AgentSetup, type ModelSelection } from '#shared/contracts/agent-models.ts';
import { recentModelsFor } from '#shared/start-picks-core.ts';
import { errorMessage } from '#shared/text.ts';
import { clearHeaderError } from '../action-status.ts';
import { agentsWithModels, configuredSetup, defaultSetup } from '../agent-setup-core.ts';
import { serverOfSession } from '../control-ws.ts';
import { inNameOrder } from '../machines/machines-core.ts';
import { holdMachine } from '../machines/machine-sessions.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { listStartPicks } from '../state/actions/add-session.ts';
import switchSessionModelAction, { SWITCH_MODEL_NOTICE_SOURCE, switchModelFailureText } from '../state/actions/switch-session-model.ts';
import type { CardLine } from './CardLine.tsx';
import { mountPendingSwitchLine } from './PendingSwitchLine.tsx';
import { reportSessionProblem } from './card-problems.ts';
import { transferSessionToDevice as runTransferSessionToDevice } from './card-transfer.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { findSessionUi } from './card-registry.ts';
import { onSessionTick } from './session-tick.ts';
import {
  decidePendingSwitchOutcome,
  deviceOptionsOf,
  enqueuePendingSwitch,
  isBetweenTurnsState,
  isMidTurnRefusal,
  markPendingSwitchRunning,
  modelDisplayLabelOf,
  pendingSwitchBannerOf,
  resetPendingSwitchGrace,
  shouldStartPendingSwitch,
  tickPendingSwitch,
} from './switch-model-core.ts';
import type { PendingSwitchBanner, PendingSwitchEntry, PendingSwitchJob } from './switch-model-core.ts';
import { showSwitchModelDialog } from './SwitchModelDialog.tsx';

const modelSelectionBySessionId = new Map<string, ModelSelection | null>();
const pendingSwitchBySessionId = new Map<string, PendingSwitchEntry>();
const pendingLineBySessionId = new Map<string, CardLine<PendingSwitchBanner>>();
const pendingMachineHoldBySessionId = new Map<string, () => void>();
let unsubscribePendingTick: (() => void) | null = null;

function isPendingSwitchRunning(sessionId: string): boolean {
  return pendingSwitchBySessionId.get(sessionId)?.phase === 'running';
}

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
  if (isPendingSwitchRunning(sessionId)) return false;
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

function switchSessionModel(sessionId: string, setup: ModelSelection): Promise<string | null> {
  return switchSessionModelAction({ id: sessionId, setup })
    .then((result) => (result.ok ? null : switchModelFailureText(result.error.message, result.refusedReply)));
}

function closePendingLine(sessionId: string): void {
  pendingLineBySessionId.get(sessionId)?.close();
  pendingLineBySessionId.delete(sessionId);
}

function acquirePendingMachineHold(sessionId: string): void {
  if (pendingMachineHoldBySessionId.has(sessionId)) return;
  const server = serverOfSession(sessionId);
  if (server === HOME_SERVER) return;
  pendingMachineHoldBySessionId.set(sessionId, holdMachine(server));
}

function releasePendingMachineHold(sessionId: string): void {
  const release = pendingMachineHoldBySessionId.get(sessionId);
  if (!release) return;
  pendingMachineHoldBySessionId.delete(sessionId);
  release();
}

function syncPendingLine(sessionId: string): void {
  const entry = pendingSwitchBySessionId.get(sessionId);
  const ui = findSessionUi(sessionId);
  if (!entry || !ui) {
    closePendingLine(sessionId);
    return;
  }
  const banner = pendingSwitchBannerOf(entry);
  const existing = pendingLineBySessionId.get(sessionId);
  if (existing) {
    existing.show(banner);
    return;
  }
  pendingLineBySessionId.set(
    sessionId,
    mountPendingSwitchLine(ui.termWrap, banner, () => clearPendingSwitch(sessionId)),
  );
}

function handlePendingSwitchTick(): void {
  for (const [sessionId, entry] of [...pendingSwitchBySessionId.entries()]) {
    const ui = findSessionUi(sessionId);
    if (!ui) {
      clearPendingSwitch(sessionId);
      continue;
    }
    const outcome = tickPendingSwitch(entry, ui.currentState);
    if (outcome.kind === 'noop') continue;
    pendingSwitchBySessionId.set(sessionId, outcome.next);
    if (outcome.kind === 'retry') startPendingSwitch(sessionId);
  }
  syncPendingTick();
}

function syncPendingTick(): void {
  const needsTick = [...pendingSwitchBySessionId.values()].some(
    (entry) => entry.phase === 'waiting' && entry.graceTicksRemaining > 0,
  );
  if (needsTick && unsubscribePendingTick === null) {
    unsubscribePendingTick = onSessionTick(handlePendingSwitchTick);
    return;
  }
  if (!needsTick && unsubscribePendingTick !== null) {
    unsubscribePendingTick();
    unsubscribePendingTick = null;
  }
}

export function clearPendingSwitch(sessionId: string): void {
  const wasRunning = isPendingSwitchRunning(sessionId);
  pendingSwitchBySessionId.delete(sessionId);
  closePendingLine(sessionId);
  releasePendingMachineHold(sessionId);
  syncPendingTick();
  if (wasRunning) findSessionUi(sessionId)?.menu.refresh();
}

function queuePendingSwitch(sessionId: string, job: PendingSwitchJob, isCurrentlyBetweenTurns: boolean): void {
  acquirePendingMachineHold(sessionId);
  pendingSwitchBySessionId.set(sessionId, enqueuePendingSwitch(job, isCurrentlyBetweenTurns));
  syncPendingLine(sessionId);
  syncPendingTick();
}

function executePendingJob(sessionId: string, job: PendingSwitchJob): Promise<string | null> {
  if (job.kind === 'move') {
    return runTransferSessionToDevice({
      sessionId,
      targetServer: job.targetServer,
      setup: job.setup,
      label: job.label,
    });
  }
  return switchSessionModel(sessionId, job.setup);
}

function startPendingSwitch(sessionId: string): void {
  runPendingSwitch(sessionId).catch((error: unknown) => {
    clearPendingSwitch(sessionId);
    reportSessionProblem(sessionId, errorMessage(error));
  });
}

async function runPendingSwitch(sessionId: string): Promise<void> {
  const entry = pendingSwitchBySessionId.get(sessionId);
  const ui = findSessionUi(sessionId);
  if (!entry || !ui || !shouldStartPendingSwitch(entry, ui.currentState)) return;

  const runningEntry = markPendingSwitchRunning(entry);
  pendingSwitchBySessionId.set(sessionId, runningEntry);
  syncPendingLine(sessionId);
  syncPendingTick();
  ui.menu.refresh();

  const refusal = await executePendingJob(sessionId, runningEntry.job);
  if (pendingSwitchBySessionId.get(sessionId) !== runningEntry) return;

  const currentState = findSessionUi(sessionId)?.currentState ?? '';
  const outcome = decidePendingSwitchOutcome(runningEntry, refusal, currentState);
  if (outcome.kind === 'done') {
    clearPendingSwitch(sessionId);
    return;
  }
  if (outcome.kind === 'wait') {
    if (runningEntry.job.kind === 'model') clearHeaderError(SWITCH_MODEL_NOTICE_SOURCE, sessionId);
    pendingSwitchBySessionId.set(sessionId, outcome.next);
    syncPendingLine(sessionId);
    syncPendingTick();
    findSessionUi(sessionId)?.menu.refresh();
    return;
  }
  clearPendingSwitch(sessionId);
  reportSessionProblem(sessionId, outcome.error);
}

export function handlePendingSwitchStateChange(sessionId: string, nextState: string): void {
  const entry = pendingSwitchBySessionId.get(sessionId);
  if (!entry) return;
  if (!isBetweenTurnsState(nextState)) {
    const reset = resetPendingSwitchGrace(entry);
    if (reset !== entry) {
      pendingSwitchBySessionId.set(sessionId, reset);
      syncPendingTick();
    }
    return;
  }
  if (shouldStartPendingSwitch(entry, nextState)) startPendingSwitch(sessionId);
}

async function submitOrQueueSwitch(sessionId: string, job: PendingSwitchJob): Promise<string | null> {
  if (isPendingSwitchRunning(sessionId)) return 'A model switch or session move is already in progress.';
  const liveUi = findSessionUi(sessionId);
  if (liveUi && !isBetweenTurnsState(liveUi.currentState)) {
    queuePendingSwitch(sessionId, job, false);
    return null;
  }
  clearPendingSwitch(sessionId);
  const refusal = await executePendingJob(sessionId, job);
  if (!isMidTurnRefusal(refusal)) return refusal;
  if (job.kind === 'model') clearHeaderError(SWITCH_MODEL_NOTICE_SOURCE, sessionId);
  const currentUi = findSessionUi(sessionId);
  if (!currentUi || (liveUi !== undefined && currentUi !== liveUi)) return null;
  queuePendingSwitch(sessionId, job, isBetweenTurnsState(currentUi.currentState));
  return null;
}

async function loadRecentModels(agent: string, server = HOME_SERVER): Promise<readonly string[]> {
  const reply = await listStartPicks(server).catch(() => null);
  return reply?.type === 'start-picks' ? recentModelsFor(reply.picks, agent) : [];
}

export function openSwitchModelDialog(sessionId: string): void {
  if (isPendingSwitchRunning(sessionId)) return;
  const switchable = switchableSetupOf(sessionId);
  if (switchable === null) return;
  const currentServer = serverOfSession(sessionId);
  const machines = inNameOrder(linkedMachines()).map(({ machine }) => machine);
  const devices = deviceOptionsOf(currentServer, machines);
  const ui = findSessionUi(sessionId);
  const label = ui?.card.dataset.session;
  const isMidTurn = ui !== undefined && !isBetweenTurnsState(ui.currentState);
  const transferSessionToDevice = (input: { sessionId: string; targetServer: ServerKey; setup: ModelSelection; label?: string }) =>
    submitOrQueueSwitch(input.sessionId, {
      kind: 'move',
      targetServer: input.targetServer,
      targetName: devices.find((device) => device.server === input.targetServer)?.name ?? 'the other device',
      setup: input.setup,
      label: input.label,
    });
  showSwitchModelDialog({
    ...switchable,
    currentServer,
    devices,
    isMidTurn,
    loadRecentModels: () => loadRecentModels(switchable.setup.agent, currentServer),
    switchModel: (setup) => submitOrQueueSwitch(sessionId, {
      kind: 'model',
      modelLabel: modelDisplayLabelOf(switchable.catalog, setup),
      setup: selectionOf(setup),
    }),
    moveSession: (targetServer, setup) => transferSessionToDevice({ sessionId, targetServer, setup: selectionOf(setup), label }),
  });
}
