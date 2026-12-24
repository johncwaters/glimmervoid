import type { Session } from '../../session/sessions.ts';
import { MACHINE_CHILDREN_ROUTE } from '../../shared/contracts/machines.ts';
import type { ChildNewsFrame, ChildVerb, ChildVerbRequestOf, MachineView } from '../../shared/contracts/machines.ts';
import type { NewsProgress } from '../core/placed-child-core.ts';
import type { ChildAnswer as MachineAnswer } from '../machines/child-machines.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { createOwedCloses } from './owed-closes.ts';

const VERB_ANSWER_TIMEOUT_MS = 15_000;

interface Placement {
  childId: string;
  childName: string;
  agentId: string;
  machineId: string;
  machineName: string;
  parent: Session;
  phase: 'asking' | 'placed' | 'ended';
  progress: NewsProgress;
  earlyFrames: ChildNewsFrame[];
  release: () => void;
}

function createPlacementStore({ machines, logger }: AgentApiRuntime) {
  const placementByChildId = new Map<string, Placement>();

  const viewOf = (machineId: string): MachineView | undefined => machines?.views().find(({ entry }) => entry.id === machineId);
  const isConnected = (machineId: string): boolean => viewOf(machineId)?.state === 'connected';

  function askAboutChild<Verb extends ChildVerb>(machineId: string, childId: string, verb: Verb, body: ChildVerbRequestOf<Verb>): Promise<MachineAnswer> {
    return machines === null ? Promise.resolve({ kind: 'unanswered' }) : machines.ask(machineId, `${MACHINE_CHILDREN_ROUTE}/${childId}/${verb}`, body, VERB_ANSWER_TIMEOUT_MS);
  }

  const owedCloses = createOwedCloses({
    isConnected, logger,
    askToClose: (machineId, childId) => askAboutChild(machineId, childId, 'close', { discard: false, cause: 'parent-ended' }),
  });

  function endPlacement(placement: Placement): void {
    if (placement.phase === 'ended') return;
    placement.phase = 'ended';
    placement.release();
  }

  function forgetPlacement(placement: Placement): void {
    endPlacement(placement);
    placementByChildId.delete(placement.childId);
  }

  return { askAboutChild, endPlacement, forgetPlacement, isConnected, owedCloses, placementByChildId, viewOf };
}

type PlacementStore = ReturnType<typeof createPlacementStore>;

export { createPlacementStore };
export type { Placement, PlacementStore };
