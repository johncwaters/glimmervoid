import { clock } from '#shared/clock.ts';
import type { AgentAccountStatus, LaneAccountLane } from '#shared/contracts/agent-accounts.ts';
import { createActionStatus } from '../action-status.ts';
import type { ActionStatus } from '../action-status.ts';
import agentAccountDefaultAction from '../state/actions/agent-account-default.ts';
import agentAccountRemoveAction from '../state/actions/agent-account-remove.ts';
import agentAccountRenameAction from '../state/actions/agent-account-rename.ts';
import agentLaneAccountAction from '../state/actions/agent-lane-account.ts';
import type { ActionResult } from '../state/define-action.ts';
import { LANE_TITLES, laneChoiceOf } from './settings-accounts-core.ts';
import { accountPlanLimitsOf, usageStatusLines } from '../usage/usage-store.ts';
import updateSettingsAction, { requestTelegramTest, requestTelemetryDeletion } from '../state/actions/update-settings.ts';
import { patchSettingsPayload } from '../state/collections/settings.ts';
import { latestUpdateJournal, latestUpdateStatus, onUpdateApplied } from '../state/collections/update.ts';
import { refreshSettingsStatus as refreshSettingsRowsStatus, setSettingsPayload } from './settings-panel-state.ts';
import { INITIAL_WORKFLOW_RULES_UI_STATE, SAVED_STATUS_MS, clearWorkflowRuleSaved, decideTelegramTestOutcome, decideTelemetryDeletionOutcome, markWorkflowRuleFailed, markWorkflowRulePending, markWorkflowRuleSaved } from './settings-view-core.ts';
import type { WorkflowRuleToggleRow } from './settings-view-core.ts';
import type { PlanLimits, PlanLimitsVendor } from '../usage/usage-store-core.ts';
import { isPhoneLayout } from '../form-factor.ts';
import updateApplyAction from '../state/actions/update-apply.ts';
import updateCheckAction from '../state/actions/update-check.ts';
import { IDLE_UPDATE_REQUEST, reduceUpdateRequest, shouldAutoCheckUpdates, updateErrorText } from '../updates-view-core.ts';
import type { UpdateRequestEvent, UpdateRequestState } from '../updates-view-core.ts';
import type { PrimaryViewDefinition } from '../view-registry-core.ts';

export type SettingsUiEvent =
  | { kind: 'status' }
  | { kind: 'update'; frame: 'status' | 'progress' | 'error' | 'request' }
  | { kind: 'activate' }
  | { kind: 'return-to-list' };

type FeatureTabView = Pick<PrimaryViewDefinition<unknown>, 'view' | 'label' | 'gate'>;

interface SectionActivation {
  sectionId: string | null;
  settingId: string | null;
  hashAtRequest: string;
  isLink: boolean;
}

let updateRequest: UpdateRequestState = IDLE_UPDATE_REQUEST;
let lastAutoUpdateCheckAt: number | null = null;
let isUpdateCheckInFlight = false;
let isAutoUpdateCheckAwaitingStatus = false;
let updateCheckSendFailure: string | null = null;
let featureTabViews: readonly FeatureTabView[] = [];
let pendingActivation: SectionActivation | null = null;
let phoneSettingsScreenProbe: () => string | null = () => null;
let restartHandler = () => {};
const phoneSettingsScreenListeners = new Set<() => void>();
const uiEventListeners = new Set<(event: SettingsUiEvent) => void>();

function notifyUiEvent(event: SettingsUiEvent): void {
  for (const listener of [...uiEventListeners]) listener(event);
}

export function onSettingsUiEvent(listener: (event: SettingsUiEvent) => void): () => void {
  uiEventListeners.add(listener);
  return () => {
    uiEventListeners.delete(listener);
  };
}

export function settingsUpdateState() {
  return {
    status: latestUpdateStatus(),
    journal: latestUpdateJournal(),
    request: updateRequest,
    lastAutoCheckAt: lastAutoUpdateCheckAt,
    isCheckInFlight: isUpdateCheckInFlight,
    checkSendFailure: updateCheckSendFailure,
  };
}

function dispatchUpdateRequest(event: UpdateRequestEvent, errorText?: string): void {
  const next = reduceUpdateRequest(updateRequest, event, errorText);
  if (next === updateRequest) return;
  updateRequest = next;
  notifyUiEvent({ kind: 'update', frame: 'request' });
}

export function requestUpdateApply(): Promise<void> {
  dispatchUpdateRequest('request-sent');
  return updateApplyAction({}).then((outcome) => {
    if (outcome.ok) return;
    dispatchUpdateRequest('error-frame', updateErrorText(outcome.error.message));
  });
}

export function requestUpdateCheck(): Promise<void> {
  lastAutoUpdateCheckAt = clock.nowMs();
  isUpdateCheckInFlight = true;
  updateCheckSendFailure = null;
  notifyUiEvent({ kind: 'update', frame: 'request' });
  return updateCheckAction({}).then((outcome) => {
    isUpdateCheckInFlight = false;
    if (!outcome.ok) updateCheckSendFailure = updateErrorText(outcome.error.message);
    notifyUiEvent({ kind: 'update', frame: 'request' });
  });
}

export function isAwaitingUpdateStatusForAutoCheck(): boolean {
  return isAutoUpdateCheckAwaitingStatus;
}

export function checkUpdatesIfStale(checkForUpdates: unknown): void {
  const status = latestUpdateStatus();
  if (!status) {
    isAutoUpdateCheckAwaitingStatus = true;
    return;
  }
  isAutoUpdateCheckAwaitingStatus = false;
  const isStale = shouldAutoCheckUpdates({ status, checkForUpdates, now: clock.nowMs(), lastAutoCheckAt: lastAutoUpdateCheckAt });
  if (isStale) void requestUpdateCheck();
}

function noteUpdateStatusApplied(): void {
  isUpdateCheckInFlight = false;
  updateCheckSendFailure = null;
  updateRequest = reduceUpdateRequest(updateRequest, 'status-frame');
  notifyUiEvent({ kind: 'update', frame: 'status' });
}

function noteUpdateProgressApplied(): void {
  updateRequest = reduceUpdateRequest(updateRequest, 'progress-frame');
  notifyUiEvent({ kind: 'update', frame: 'progress' });
}

onUpdateApplied((message) => {
  if (message.type === 'update-status') noteUpdateStatusApplied();
  if (message.type === 'update-progress') noteUpdateProgressApplied();
});

export function applySettingsUpdateError(message: { scope?: string; message: string }): boolean {
  if (message.scope !== 'update') return false;
  const errorText = updateErrorText(message.message);
  const wasApplyRequested = updateRequest.requested;
  updateRequest = reduceUpdateRequest(updateRequest, 'error-frame', errorText);
  isUpdateCheckInFlight = false;
  if (!wasApplyRequested) updateCheckSendFailure = errorText;
  notifyUiEvent({ kind: 'update', frame: 'error' });
  return true;
}

export function setSettingsRestartHandler(handler: () => void): void {
  restartHandler = handler;
}

export function restartServer(): void {
  restartHandler();
}

export function setFeatureTabViews(views: readonly FeatureTabView[]): void {
  featureTabViews = [...views];
}

export function settingsFeatureTabViews(): readonly FeatureTabView[] {
  return featureTabViews;
}

export function activateSettingsSection(
  sectionId: string | null = null,
  settingId: string | null = null,
  linkHash: string | null = null,
): void {
  const isPendingTargeted = pendingActivation !== null && (pendingActivation.sectionId !== null || pendingActivation.isLink);
  if (sectionId === null && linkHash === null && isPendingTargeted) return;
  pendingActivation = { sectionId, settingId, hashAtRequest: linkHash ?? location.hash, isLink: linkHash !== null };
  notifyUiEvent({ kind: 'activate' });
}

export function takePendingSettingsActivation(): SectionActivation | null {
  const activation = pendingActivation;
  pendingActivation = null;
  return activation;
}

export function setPhoneSettingsScreenProbe(probe: () => string): void {
  phoneSettingsScreenProbe = probe;
}

export function notifyPhoneSettingsScreenChanged(): void {
  for (const listener of [...phoneSettingsScreenListeners]) listener();
}

export function onPhoneSettingsScreenChanged(listener: () => void): () => void {
  phoneSettingsScreenListeners.add(listener);
  return () => {
    phoneSettingsScreenListeners.delete(listener);
  };
}

export function canReturnToSettingsList(): boolean {
  return isPhoneLayout() && phoneSettingsScreenProbe() === 'section';
}

export function returnToSettingsList(): void {
  if (!canReturnToSettingsList()) return;
  notifyUiEvent({ kind: 'return-to-list' });
}

export function refreshSettingsStatus(): void {
  notifyUiEvent({ kind: 'status' });
}

export function readAccountPlanLimits(vendor: PlanLimitsVendor, accountId: string | null): PlanLimits | null {
  return accountPlanLimitsOf(vendor, accountId);
}

export const agentAccountsStatus = createActionStatus('settings-agent-accounts-status');
export const laneAccountsStatus = createActionStatus('settings-lane-accounts-status');

async function sendAccountRequest(status: ActionStatus, busyText: string, send: () => Promise<ActionResult>): Promise<string | null> {
  status.show('busy', busyText);
  const outcome = await send();
  if (!outcome.ok) {
    status.show('error', outcome.error.message);
    return outcome.error.message;
  }
  status.clear();
  return null;
}

export async function removeAgentAccount(account: AgentAccountStatus): Promise<void> {
  await sendAccountRequest(agentAccountsStatus, `Removing ${account.label}.`, () => agentAccountRemoveAction({ accountId: account.accountId }));
}

export async function makeAgentAccountDefault(agent: string, account: AgentAccountStatus): Promise<void> {
  await sendAccountRequest(agentAccountsStatus, `Making ${account.label} the default.`, () => agentAccountDefaultAction({ agent, accountId: account.accountId }));
}

export async function renameAgentAccount(accountId: string | null, label: string, agent?: string): Promise<string | null> {
  return sendAccountRequest(agentAccountsStatus, `Renaming ${label}.`, () => agentAccountRenameAction({ accountId, label, agent }));
}

export async function chooseLaneAccount(lane: LaneAccountLane, value: string): Promise<void> {
  await sendAccountRequest(laneAccountsStatus, `Saving the ${LANE_TITLES[lane]} account.`, () => agentLaneAccountAction({ lane, ...laneChoiceOf(value) }));
}

export function readUsageStatusLines(): string[] {
  return usageStatusLines();
}

let workflowRulesUiState = INITIAL_WORKFLOW_RULES_UI_STATE;

export function readWorkflowRulesUiState(): typeof INITIAL_WORKFLOW_RULES_UI_STATE {
  return workflowRulesUiState;
}

function clearWorkflowRuleSavedLater(ruleId: string): void {
  window.setTimeout(() => {
    const clearedState = clearWorkflowRuleSaved(workflowRulesUiState, ruleId);
    if (clearedState === workflowRulesUiState) return;
    workflowRulesUiState = clearedState;
    refreshSettingsRowsStatus();
  }, SAVED_STATUS_MS);
}

export async function saveWorkflowRuleToggle(rule: WorkflowRuleToggleRow, isTurningOn: boolean): Promise<void> {
  workflowRulesUiState = markWorkflowRulePending(workflowRulesUiState, rule.id);
  refreshSettingsRowsStatus();
  const outcome = await updateSettingsAction({ settings: { workflows: { rules: [{ id: rule.id, enabled: isTurningOn }] } } });
  if (outcome.ok && outcome.reply.type === 'settings-updated') {
    workflowRulesUiState = markWorkflowRuleSaved(workflowRulesUiState, rule.id);
    clearWorkflowRuleSavedLater(rule.id);
    refreshSettingsRowsStatus();
    return;
  }
  const errorText = outcome.ok ? 'The server did not confirm the save.' : outcome.error.message;
  workflowRulesUiState = markWorkflowRuleFailed(workflowRulesUiState, rule.id, errorText);
  refreshSettingsRowsStatus();
}

export async function sendTelegramTest(status: ActionStatus): Promise<void> {
  const reply = await requestTelegramTest(status);
  if (reply?.type !== 'telegram-test-result') return;
  setSettingsPayload(patchSettingsPayload({ telegramDelivery: reply.telegramDelivery }));
  const outcome = decideTelegramTestOutcome(reply.ok, reply.error ?? undefined);
  status.show(outcome.tone ?? 'error', outcome.text);
}

export const telemetryDeletionStatus = createActionStatus('settings-telemetry-deletion-status');
let pendingTelemetryDeletion: Promise<void> | null = null;
const telemetryDeletionListeners = new Set<() => void>();

export function isTelemetryDeletionSending(): boolean {
  return pendingTelemetryDeletion !== null;
}

export function onTelemetryDeletionChanged(listener: () => void): () => void {
  telemetryDeletionListeners.add(listener);
  return () => { telemetryDeletionListeners.delete(listener); };
}

function notifyTelemetryDeletionChanged(): void {
  for (const listener of telemetryDeletionListeners) listener();
}

async function sendTelemetryDeletion(): Promise<void> {
  const reply = await requestTelemetryDeletion(telemetryDeletionStatus);
  pendingTelemetryDeletion = null;
  notifyTelemetryDeletionChanged();
  if (reply?.type !== 'telemetry-deletion-result') return;
  const outcome = decideTelemetryDeletionOutcome(reply.ok);
  telemetryDeletionStatus.show(outcome.tone ?? 'error', outcome.text);
}

export function deleteTelemetryData(): Promise<void> {
  pendingTelemetryDeletion = sendTelemetryDeletion();
  notifyTelemetryDeletionChanged();
  return pendingTelemetryDeletion;
}
