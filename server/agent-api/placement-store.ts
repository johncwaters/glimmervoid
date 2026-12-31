import type { Session } from '../../session/sessions.ts';
import { MACHINE_CHILDREN_ROUTE } from '../../shared/contracts/machines.ts';
import type { ChildNewsFrame, ChildVerb, ChildVerbRequestOf, MachineView, StoredPlacement } from '../../shared/contracts/machines.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { readThroughSeqOf } from '../core/placed-child-core.ts';
import type { NewsProgress } from '../core/placed-child-core.ts';
import type { ChildAnswer as MachineAnswer } from '../machines/child-machines.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { createOwedCloses } from './owed-closes.ts';
import { onParentStopped } from './parent-stop.ts';
import { createPlacementRecord } from './placement-record.ts';

const VERB_ANSWER_TIMEOUT_MS = 15_000;

type PlacementIdentity = Pick<StoredPlacement, 'childId' | 'childName' | 'agentId' | 'machineId' | 'machineName' | 'linkKind' | 'handDeviceId' | 'isHomeEgress'>;

interface Placement extends PlacementIdentity {
  parent: Session;
  phase: 'asking' | 'placed' | 'ended';
  progress: NewsProgress;
  machineSeqByHomeSeq: Map<number, number>;
  readThroughSeq: number;
  unreadDroppedCount: number;
  isNewsPending: boolean;
  holder: 'machine' | 'closing' | 'gone' | 'nobody';
  earlyFrames: ChildNewsFrame[];
  stopWatchingParent: () => void;
}

function storedPlacementOf({ childId, childName, agentId, machineId, machineName, linkKind, handDeviceId, isHomeEgress, parent, phase, readThroughSeq, unreadDroppedCount, progress }: Placement): StoredPlacement {
  return {
    childId, childName, agentId, machineId, machineName, parentId: parent.id, readThroughSeq, machineDroppedCount: progress.machineDroppedCount, unreadDroppedCount, hasEnded: phase === 'ended',
    ...(linkKind === undefined ? {} : { linkKind }),
    ...(handDeviceId === undefined ? {} : { handDeviceId }),
    ...(isHomeEgress === true ? { isHomeEgress: true } : {}),
  };
}

function createMachineAsker({ machines }: AgentApiRuntime) {
  const viewOf = (machineId: string): MachineView | undefined => machines?.views().find(({ entry }) => entry.id === machineId);
  const isConnected = (machineId: string): boolean => viewOf(machineId)?.state === 'connected';

  function askAboutChild<Verb extends ChildVerb>(machineId: string, childId: string, verb: Verb, body: ChildVerbRequestOf<Verb>): Promise<MachineAnswer> {
    return machines === null ? Promise.resolve({ kind: 'unanswered' }) : machines.ask(machineId, `${MACHINE_CHILDREN_ROUTE}/${childId}/${verb}`, body, VERB_ANSWER_TIMEOUT_MS);
  }

  return { askAboutChild, isConnected, viewOf };
}

function noteWhatParentRead(placement: Placement, { unread, droppedCount }: AgentChannel['toParent']): void {
  const { machineSeqByHomeSeq, progress } = placement;
  const unreadSeqs = new Set(unread.map(({ seq }) => seq));
  for (const homeSeq of machineSeqByHomeSeq.keys()) if (!unreadSeqs.has(homeSeq)) machineSeqByHomeSeq.delete(homeSeq);
  placement.readThroughSeq = readThroughSeqOf(progress, machineSeqByHomeSeq.values());
  placement.unreadDroppedCount = droppedCount;
}

function markPlaced(placement: Placement): void {
  if (placement.phase === 'asking') placement.phase = 'placed';
}

function endPlacement(placement: Placement): void {
  if (placement.phase === 'ended') return;
  placement.phase = 'ended';
  placement.parent.noteAgentChildExit();
}

function createPlacementStore(runtime: AgentApiRuntime) {
  const { channelsByChildId, logger, remoteEgress } = runtime;
  const { askAboutChild, isConnected, viewOf } = createMachineAsker(runtime);
  const placementByChildId = new Map<string, Placement>();
  const sessionOf = ({ machineId, childId }: Placement) => viewOf(machineId)?.sessions.find(({ id }) => id === childId);
  const record = createPlacementRecord(runtime);
  const owedCloses = createOwedCloses({
    isConnected, logger,
    askToClose: (machineId, childId) => askAboutChild(machineId, childId, 'close', { discard: false, cause: 'parent-ended' }),
  });

  function endPlacementAndRevoke(placement: Placement): void {
    endPlacement(placement);
    remoteEgress?.revokeByChild(placement.childId);
  }

  function saveRecord(): void {
    record.save(() => [...placementByChildId.values()].filter(({ phase, holder }) => phase !== 'asking' && (holder === 'machine' || holder === 'gone')).map(storedPlacementOf));
  }

  function hold(identity: PlacementIdentity, parent: Session, phase: Placement['phase'], progress: NewsProgress): Placement {
    const placement: Placement = {
      ...identity, parent, phase, progress,
      machineSeqByHomeSeq: new Map(),
      readThroughSeq: progress.lastSeq,
      unreadDroppedCount: 0,
      isNewsPending: false,
      holder: 'machine',
      earlyFrames: [],
      stopWatchingParent: onParentStopped(parent, () => {
        if (placement.phase === 'asking') endPlacementAndRevoke(placement);
        closeOnMachine(placement);
      }),
    };
    placementByChildId.set(identity.childId, placement);
    parent.beginAgentSpawn();
    return placement;
  }

  function closeOnMachine(placement: Placement): void {
    remoteEgress?.revokeByChild(placement.childId); placement.holder = 'closing';
    owedCloses.owe(placement.machineId, placement.childId);
    saveRecord();
  }

  function forgetPlacement(placement: Placement): void {
    endPlacementAndRevoke(placement);
    placement.stopWatchingParent();
    placementByChildId.delete(placement.childId);
  }

  function noteProgress(placement: Placement): void {
    const { childId, machineId } = placement;
    const mailbox = channelsByChildId.get(childId)?.toParent;
    if (mailbox === undefined) return;
    noteWhatParentRead(placement, mailbox);
    const isSettled = placement.phase === 'ended' && placement.holder !== 'nobody' && ((mailbox.unread.length === 0 && !placement.isNewsPending) || placement.holder === 'closing');
    if (isSettled) {
      if (placement.holder !== 'gone') owedCloses.owe(machineId, childId);
      placement.holder = 'nobody';
      placement.stopWatchingParent();
    }
    saveRecord();
  }

  return { askAboutChild, closeOnMachine, endPlacement: endPlacementAndRevoke, forgetPlacement, hold, isConnected, markPlaced, noteProgress, owedCloses, placementByChildId, record, saveRecord, sessionOf, viewOf };
}

type PlacementStore = ReturnType<typeof createPlacementStore>;

export { createPlacementStore };
export type { Placement, PlacementStore };
