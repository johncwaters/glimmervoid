import type { LinkedMachineState } from '#shared/contracts/agent-machines.ts';
import type { LinkedMachine } from '#shared/contracts/machines.ts';
import { reasonTextOf, stateNoteOf } from '../machines/machines-core.ts';
import { HOME_SERVER } from '../server-key-core.ts';
import type { WakeableMachine } from '../machines/machines-core.ts';
import type { ServerKey } from '../server-key-core.ts';
import type { ActionStatusTone } from '../ui/ActionStatusLine.tsx';
import type { addSessionDisplayOf } from './add-session-picker-core.ts';

export interface MachineChoiceState {
  machines: readonly LinkedMachine[];
  pickedMachineId: string | null;
  isListOpen: boolean;
}

export interface MachineSlotOption {
  key: string;
  machineId: string | null;
  label: string;
  noteText: string | null;
}

export type MachineSlotPanelView =
  | { kind: 'list'; options: readonly MachineSlotOption[]; pickedKey: string }
  | { kind: 'away'; tone: ActionStatusTone | null; stateText: string; reasonText: string | null; wakeable: WakeableMachine | null };

export interface MachineSlotView {
  wordText: string | null;
  panel: MachineSlotPanelView | null;
  server: ServerKey;
  isReady: boolean;
}

type AddSessionDisplay = ReturnType<typeof addSessionDisplayOf>;

export const CONNECTING_TEXT = 'Its projects show here once it is connected.';
const AWAY_TEXT_BY_STATE: Readonly<Record<Exclude<LinkedMachineState, 'connected'>, string>> = {
  waking: 'is waking',
  asleep: 'is asleep',
  reconnecting: 'is reconnecting',
  unreachable: 'is unreachable',
  'needs-update': 'needs an update',
};
const AWAY_TONE_BY_STATE: Readonly<Record<Exclude<LinkedMachineState, 'connected'>, ActionStatusTone | null>> = {
  waking: 'busy',
  asleep: null,
  reconnecting: 'busy',
  unreachable: 'error',
  'needs-update': 'error',
};
const HOME_WORD = 'this machine';
const HOME_OPTION: MachineSlotOption = { key: 'home', machineId: null, label: 'This machine', noteText: null };
const NOTHING_EXPANDED = { agent: 'false', account: 'false', model: 'false', project: 'false' } as const;

function optionOf(machine: LinkedMachine): MachineSlotOption {
  return { key: `machine:${machine.id}`, machineId: machine.id, label: machine.name, noteText: stateNoteOf(machine) };
}

function awayPanelOf(machine: LinkedMachine): MachineSlotPanelView | null {
  if (machine.state === 'connected') return null;
  const { id, name, state, canWake } = machine;
  const reasonText = reasonTextOf(machine);
  return {
    kind: 'away',
    tone: AWAY_TONE_BY_STATE[state],
    stateText: `${name} ${AWAY_TEXT_BY_STATE[state]}`,
    reasonText: canWake ? null : reasonText ?? CONNECTING_TEXT,
    wakeable: canWake ? { id, name, state, reasonText } : null,
  };
}

export function machineSlotViewOf(state: MachineChoiceState): MachineSlotView {
  if (state.machines.length === 0) return { wordText: null, panel: null, server: HOME_SERVER, isReady: true };
  const pickedMachine = state.machines.find(({ id }) => id === state.pickedMachineId) ?? null;
  const options = [HOME_OPTION, ...state.machines.map(optionOf)];
  const listPanel: MachineSlotPanelView = { kind: 'list', options, pickedKey: pickedMachine ? optionOf(pickedMachine).key : HOME_OPTION.key };
  const awayPanel = pickedMachine ? awayPanelOf(pickedMachine) : null;
  return {
    wordText: pickedMachine?.name ?? HOME_WORD,
    panel: state.isListOpen ? listPanel : awayPanel,
    server: pickedMachine?.id ?? HOME_SERVER,
    isReady: awayPanel === null,
  };
}

export function displayBesideMachine(display: AddSessionDisplay, { panel, isReady }: MachineSlotView): AddSessionDisplay {
  if (panel === null) return display;
  return {
    ...display,
    agentWordDisabled: display.agentWordDisabled || !isReady,
    accountWordDisabled: display.accountWordDisabled || !isReady,
    modelWordDisabled: display.modelWordDisabled || !isReady,
    repoWordDisabled: display.repoWordDisabled || !isReady,
    expandedBySlot: NOTHING_EXPANDED,
    pickHidden: true,
    workspaceHidden: true,
    folderHidden: true,
    confirmDisabled: display.confirmDisabled || !isReady,
    signInHintHidden: display.signInHintHidden || !isReady,
    unprotectedHintHidden: display.unprotectedHintHidden || !isReady,
  };
}

export function machineFocusTargetOf({ panel }: MachineSlotView, isPhoneLayout: boolean): 'machine-word' | 'dialog' | 'selected-row' | null {
  if (panel === null) return null;
  if (panel.kind === 'away') return 'machine-word';
  return isPhoneLayout ? 'dialog' : 'selected-row';
}
