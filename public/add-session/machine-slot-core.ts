import type { LinkedMachine } from '#shared/contracts/machines.ts';
import { remoteNoticeOf } from '../machines/machine-frame-core.ts';
import type { FramePhase } from '../machines/machine-frame-core.ts';
import { reasonTextOf, stateNoteOf } from '../machines/machines-core.ts';
import type { ActionStatusTone } from '../ui/ActionStatusLine.tsx';
import type { addSessionDisplayOf } from './add-session-picker-core.ts';

export interface MachineChoiceState {
  machines: readonly LinkedMachine[];
  pickedMachineId: string | null;
  pickedPhase: FramePhase;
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
  | { kind: 'away'; tone: ActionStatusTone; stateText: string; reasonText: string };

export interface MachineSlotView {
  wordText: string | null;
  panel: MachineSlotPanelView | null;
  isHomePicked: boolean;
}

type AddSessionDisplay = ReturnType<typeof addSessionDisplayOf>;

const CONNECTING_TEXT = 'Its projects show here once it is connected.';
const HOME_WORD = 'this machine';
const HOME_OPTION: MachineSlotOption = { key: 'home', machineId: null, label: 'This machine', noteText: null };
const NOTHING_EXPANDED = { agent: 'false', account: 'false', model: 'false', project: 'false' } as const;

function optionOf(machine: LinkedMachine): MachineSlotOption {
  return { key: `machine:${machine.id}`, machineId: machine.id, label: machine.name, noteText: stateNoteOf(machine) };
}

export function pickedMachineOf({ machines, pickedMachineId }: MachineChoiceState): LinkedMachine | null {
  return machines.find(({ id }) => id === pickedMachineId) ?? null;
}

function awayPanelOf(machine: LinkedMachine, phase: FramePhase): MachineSlotPanelView | null {
  const notice = remoteNoticeOf(machine, phase);
  if (notice === null) return null;
  const isOnItsWay = machine.state === 'reconnecting' || machine.state === 'waking' || (machine.state === 'connected' && phase.kind === 'opening');
  const failedText = machine.state === 'connected' && phase.kind === 'failed' ? phase.reasonText : null;
  return { kind: 'away', tone: isOnItsWay ? 'busy' : 'error', stateText: notice.title, reasonText: failedText ?? reasonTextOf(machine) ?? CONNECTING_TEXT };
}

export function machineSlotViewOf(state: MachineChoiceState): MachineSlotView {
  if (state.machines.length === 0) return { wordText: null, panel: null, isHomePicked: true };
  const pickedMachine = pickedMachineOf(state);
  const options = [HOME_OPTION, ...state.machines.map(optionOf)];
  const listPanel: MachineSlotPanelView = { kind: 'list', options, pickedKey: pickedMachine ? optionOf(pickedMachine).key : HOME_OPTION.key };
  const awayPanel = pickedMachine ? awayPanelOf(pickedMachine, state.pickedPhase) : null;
  return { wordText: pickedMachine?.name ?? HOME_WORD, panel: state.isListOpen ? listPanel : awayPanel, isHomePicked: pickedMachine === null };
}

export function displayBesideMachine(display: AddSessionDisplay, { panel, isHomePicked }: MachineSlotView): AddSessionDisplay {
  if (panel === null && isHomePicked) return display;
  return {
    ...display,
    agentWordDisabled: display.agentWordDisabled || !isHomePicked,
    accountWordDisabled: display.accountWordDisabled || !isHomePicked,
    modelWordDisabled: display.modelWordDisabled || !isHomePicked,
    repoWordDisabled: display.repoWordDisabled || !isHomePicked,
    expandedBySlot: NOTHING_EXPANDED,
    pickHidden: true,
    workspaceHidden: true,
    folderHidden: true,
    confirmDisabled: display.confirmDisabled || !isHomePicked,
    signInHintHidden: display.signInHintHidden || !isHomePicked,
    unprotectedHintHidden: display.unprotectedHintHidden || !isHomePicked,
  };
}

export function machineFocusTargetOf({ panel }: MachineSlotView, isPhoneLayout: boolean): 'machine-word' | 'dialog' | 'selected-row' | null {
  if (panel === null) return null;
  if (panel.kind === 'away') return 'machine-word';
  return isPhoneLayout ? 'dialog' : 'selected-row';
}
