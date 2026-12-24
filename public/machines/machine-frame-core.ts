import type { FrameView } from '#shared/contracts/machine-frame.ts';
import type { LinkedMachine, LinkedMachineState } from '#shared/contracts/machines.ts';
import { reasonTextOf } from './machines-core.ts';

export type StartView = Extract<FrameView, { kind: 'add-session' }>;

export interface RemoteView {
  machineId: string;
  view: StartView;
}

export type FramePhase = { kind: 'opening' } | { kind: 'ready' } | { kind: 'failed'; reasonText: string };

export interface RemoteNotice {
  title: string;
  text: string;
  canTryAgain: boolean;
}

const TITLE_ENDING_BY_STATE: Readonly<Record<Exclude<LinkedMachineState, 'connected'>, string>> = {
  waking: 'is waking',
  asleep: 'is asleep',
  reconnecting: 'is reconnecting',
  unreachable: 'is unreachable',
  'needs-update': 'needs an update',
};

export function namedView(view: FrameView, machineName: string | undefined): FrameView {
  return { ...view, machineName };
}

export function remoteNoticeOf(machine: LinkedMachine | null, phase: FramePhase): RemoteNotice | null {
  if (machine === null) return { title: 'Reconnecting', text: 'Waiting for the list of linked machines.', canTryAgain: false };
  if (machine.state !== 'connected') {
    return {
      title: `${machine.name} ${TITLE_ENDING_BY_STATE[machine.state]}`,
      text: reasonTextOf(machine) ?? 'It opens here again once it is connected.',
      canTryAgain: false,
    };
  }
  if (phase.kind === 'failed') return { title: `${machine.name} did not open`, text: phase.reasonText, canTryAgain: true };
  if (phase.kind === 'opening') return { title: `Opening ${machine.name}`, text: 'Connecting to it.', canTryAgain: false };
  return null;
}
