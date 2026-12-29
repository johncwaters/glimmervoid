import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { SESSION_TRANSFER_MIN_PROTOCOL } from '#shared/contracts/machines.ts';
import type { LinkedMachine } from '#shared/contracts/machines.ts';
import { modelsOf } from '../agent-setup-core.ts';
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

const AGENT_DEFAULT_MODEL_LABEL = "Agent's default";
const HOME_DEVICE_NAME = 'this machine';
const SWITCH_MODEL_HINT = 'Switching restarts the agent on the model you pick and resumes its conversation. Your default for new sessions stays as it is.';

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

export function supportsSessionTransfer(machine: Pick<LinkedMachine, 'state' | 'negotiatedProtocol'>): boolean {
  return machine.state === 'connected'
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

export function switchDialogCopyOf(currentServer: ServerKey, pickedServer: ServerKey, devices: readonly SwitchDeviceOption[]) {
  if (pickedServer === currentServer) {
    return { isMoving: false, message: SWITCH_MODEL_HINT, confirmLabel: 'Switch' };
  }
  const targetName = devices.find((device) => device.server === pickedServer)?.name ?? 'the other device';
  return {
    isMoving: true,
    message: `Moving copies this branch and uncommitted changes to ${targetName}, starts a fresh conversation with a handoff from the trace, and removes this session once the new one starts.`,
    confirmLabel: 'Move session',
  };
}

export function unlistedModelChoice(catalog: AgentModelCatalog, setup: AgentSetup): { label: string; value: string } | null {
  const isListed = setup.model !== null && modelsOf(catalog, setup.agent).some((model) => model.id === setup.model);
  if (isListed) return null;
  return { label: `${setup.model ?? AGENT_DEFAULT_MODEL_LABEL} (current)`, value: setup.model ?? '' };
}
