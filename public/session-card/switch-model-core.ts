import type { AgentModelCatalog, AgentSetup, ModelSelection } from '#shared/contracts/agent-models.ts';
import { SESSION_TRANSFER_MIN_PROTOCOL } from '#shared/contracts/machines.ts';
import type { LinkedMachine } from '#shared/contracts/machines.ts';
import { BETWEEN_TURN_STATES } from '#shared/states.ts';
import type { SessionState } from '#shared/states.ts';
import { effortOf, modelsOf } from '../agent-setup-core.ts';
import { HOME_SERVER } from '../server-key-core.ts';
import type { ServerKey } from '../server-key-core.ts';

type SwitchModelPhase = 'idle' | 'switching' | 'moving' | 'refused';

interface SwitchModelState {
  readonly phase: SwitchModelPhase;
  readonly errorText: string;
}

export interface SwitchDeviceOption {
  readonly server: ServerKey;
  readonly label: string;
  readonly name: string;
}

export type PendingSwitchJob =
  | { readonly kind: 'move'; readonly targetServer: ServerKey; readonly targetName: string; readonly setup: ModelSelection; readonly label?: string }
  | { readonly kind: 'model'; readonly modelLabel: string; readonly setup: ModelSelection };

export interface PendingSwitchEntry {
  readonly phase: 'waiting' | 'running';
  readonly job: PendingSwitchJob;
  readonly graceRetries: number;
  readonly graceTicksRemaining: number;
}

export interface PendingSwitchBanner {
  readonly text: string;
  readonly canCancel: boolean;
}

type PendingSwitchOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'wait'; readonly next: PendingSwitchEntry }
  | { readonly kind: 'fail'; readonly error: string };

type PendingSwitchTickOutcome =
  | { readonly kind: 'noop' }
  | { readonly kind: 'update'; readonly next: PendingSwitchEntry }
  | { readonly kind: 'retry'; readonly next: PendingSwitchEntry };

const MAX_GRACE_RETRIES = 6;
const GRACE_RETRY_TICKS = 2;

const AGENT_DEFAULT_MODEL_LABEL = "Agent's default";
const HOME_DEVICE_NAME = 'this machine';
const SWITCH_MODEL_HINT = 'Switching restarts the agent on the model you pick and resumes its conversation. Your default for new sessions stays as it is.';
const MID_TURN_MOVE_REFUSAL = 'The agent is mid-turn. Move the session once it finishes.';
const MID_TURN_SWITCH_MODEL_REFUSAL = 'The agent is mid-turn. Switch the model once it finishes.';

export function isMidTurnRefusal(error: string | null | undefined): boolean {
  return error === MID_TURN_MOVE_REFUSAL || error === MID_TURN_SWITCH_MODEL_REFUSAL;
}

const STATUS_BY_PHASE: Readonly<Record<SwitchModelPhase, string>> = {
  idle: '',
  switching: 'Restarting the agent on the new model.',
  moving: 'Moving the session to the new device.',
  refused: '',
};

export const INITIAL_SWITCH_MODEL_STATE: SwitchModelState = { phase: 'idle', errorText: '' };
export const MODEL_SWITCH_STARTED: SwitchModelState = { phase: 'switching', errorText: '' };
export const SESSION_MOVE_STARTED: SwitchModelState = { phase: 'moving', errorText: '' };

export function modelSwitchRefused(errorText: string): SwitchModelState {
  return { phase: 'refused', errorText };
}

export function switchModelDisplayOf(state: SwitchModelState) {
  return {
    canSwitch: state.phase === 'idle' || state.phase === 'refused',
    statusText: STATUS_BY_PHASE[state.phase],
    errorText: state.errorText,
  };
}

export function supportsSessionTransfer(machine: Pick<LinkedMachine, 'state' | 'negotiatedProtocol' | 'canOpenFrame'>): boolean {
  return machine.canOpenFrame !== false
    && machine.state === 'connected'
    && typeof machine.negotiatedProtocol === 'number'
    && machine.negotiatedProtocol >= SESSION_TRANSFER_MIN_PROTOCOL;
}

export function deviceOptionsOf(currentServer: ServerKey, machines: readonly LinkedMachine[]): SwitchDeviceOption[] {
  if (currentServer !== HOME_SERVER) {
    const currentMachine = machines.find((machine) => machine.id === currentServer);
    if (currentMachine === undefined || !supportsSessionTransfer(currentMachine)) return [];
  }
  const connected = machines.filter((machine) => supportsSessionTransfer(machine));
  if (connected.length === 0) return [];
  const homeOption: SwitchDeviceOption = {
    server: HOME_SERVER,
    name: HOME_DEVICE_NAME,
    label: currentServer === HOME_SERVER ? 'This machine (current)' : 'This machine',
  };
  const remoteOptions = connected.map((machine): SwitchDeviceOption => ({
    server: machine.id,
    name: machine.name,
    label: machine.id === currentServer ? `${machine.name} (current)` : machine.name,
  }));
  return [homeOption, ...remoteOptions];
}

export function switchDialogCopyOf(
  currentServer: ServerKey,
  pickedServer: ServerKey,
  devices: readonly SwitchDeviceOption[],
  isMidTurn = false,
) {
  if (pickedServer === currentServer) {
    return {
      isMoving: false,
      message: isMidTurn
        ? `${SWITCH_MODEL_HINT} The agent is mid-turn, so Glimmervoid will switch once this turn finishes.`
        : SWITCH_MODEL_HINT,
      confirmLabel: isMidTurn ? 'Switch after turn' : 'Switch',
    };
  }
  const targetName = devices.find((device) => device.server === pickedServer)?.name ?? 'the other device';
  const baseMessage = `Moving copies this branch and uncommitted changes to ${targetName}, starts a fresh conversation with a handoff from the trace, and removes this session once the new one starts.`;
  return {
    isMoving: true,
    message: isMidTurn
      ? `${baseMessage} The agent is mid-turn, so Glimmervoid will move it once this turn finishes.`
      : baseMessage,
    confirmLabel: isMidTurn ? 'Move after turn' : 'Move session',
  };
}

export function unlistedModelChoice(catalog: AgentModelCatalog, setup: AgentSetup): { label: string; value: string } | null {
  const isListed = setup.model !== null && modelsOf(catalog, setup.agent).some((model) => model.id === setup.model);
  if (isListed) return null;
  return { label: `${setup.model ?? AGENT_DEFAULT_MODEL_LABEL} (current)`, value: setup.model ?? '' };
}

export function modelDisplayLabelOf(catalog: AgentModelCatalog, setup: AgentSetup): string {
  const matched = setup.model === null ? undefined : modelsOf(catalog, setup.agent).find((model) => model.id === setup.model);
  const baseLabel = matched?.label ?? setup.model ?? AGENT_DEFAULT_MODEL_LABEL;
  const effort = effortOf(setup);
  return effort ? `${baseLabel} (${effort})` : baseLabel;
}

export function isBetweenTurnsState(state: string): boolean {
  return BETWEEN_TURN_STATES.includes(state as SessionState);
}

export function enqueuePendingSwitch(job: PendingSwitchJob, isCurrentlyBetweenTurns = false): PendingSwitchEntry {
  return {
    phase: 'waiting',
    job,
    graceRetries: 0,
    graceTicksRemaining: isCurrentlyBetweenTurns ? GRACE_RETRY_TICKS : 0,
  };
}

export function shouldStartPendingSwitch(entry: PendingSwitchEntry | undefined, state: string): boolean {
  return entry !== undefined && entry.phase === 'waiting' && isBetweenTurnsState(state);
}

export function markPendingSwitchRunning(entry: PendingSwitchEntry): PendingSwitchEntry {
  return { ...entry, phase: 'running', graceTicksRemaining: 0 };
}

export function resetPendingSwitchGrace(entry: PendingSwitchEntry): PendingSwitchEntry {
  if (entry.graceRetries === 0 && entry.graceTicksRemaining === 0) return entry;
  return { ...entry, graceRetries: 0, graceTicksRemaining: 0 };
}

export function tickPendingSwitch(entry: PendingSwitchEntry, currentState: string): PendingSwitchTickOutcome {
  if (entry.phase !== 'waiting') return { kind: 'noop' };
  if (!isBetweenTurnsState(currentState)) {
    const reset = resetPendingSwitchGrace(entry);
    return reset === entry ? { kind: 'noop' } : { kind: 'update', next: reset };
  }
  if (entry.graceTicksRemaining <= 0) return { kind: 'noop' };
  if (entry.graceTicksRemaining === 1) {
    return { kind: 'retry', next: { ...entry, graceTicksRemaining: 0 } };
  }
  return { kind: 'update', next: { ...entry, graceTicksRemaining: entry.graceTicksRemaining - 1 } };
}

export function decidePendingSwitchOutcome(
  entry: PendingSwitchEntry,
  refusal: string | null,
  currentState: string,
): PendingSwitchOutcome {
  if (refusal === null) return { kind: 'done' };
  if (isMidTurnRefusal(refusal)) {
    if (!isBetweenTurnsState(currentState)) {
      return { kind: 'wait', next: { ...entry, phase: 'waiting', graceRetries: 0, graceTicksRemaining: 0 } };
    }
    if (entry.graceRetries < MAX_GRACE_RETRIES) {
      return {
        kind: 'wait',
        next: {
          ...entry,
          phase: 'waiting',
          graceRetries: entry.graceRetries + 1,
          graceTicksRemaining: GRACE_RETRY_TICKS,
        },
      };
    }
    return { kind: 'fail', error: refusal };
  }
  return { kind: 'fail', error: refusal };
}

export function pendingSwitchBannerOf(entry: PendingSwitchEntry): PendingSwitchBanner {
  if (entry.phase === 'running') {
    return {
      text: entry.job.kind === 'move'
        ? `Moving to ${entry.job.targetName}...`
        : `Switching to ${entry.job.modelLabel}...`,
      canCancel: false,
    };
  }
  return {
    text: entry.job.kind === 'move'
      ? `Waiting for turn to finish before moving to ${entry.job.targetName}.`
      : `Waiting for turn to finish before switching to ${entry.job.modelLabel}.`,
    canCancel: true,
  };
}
