import { EventEmitter } from 'node:events';
import type { Session } from '../../session/sessions.ts';
import type { StoredHeldFor } from '../../shared/contracts/spawned-children.ts';
import { STATES } from '../../shared/states.ts';

interface HomeParentFacts {
  id: string;
  name: string;
  path: string;
  dangerouslySkipPermissions: boolean;
  saneYolo: boolean;
}

interface HomeParentListener {
  onNews: () => void;
  onWorktreeKept: () => void;
  onChildSettled: () => void;
  heldFor: () => StoredHeldFor;
}

type SpawningParent = Pick<Session, 'agentSpawnBudget' | 'beginAgentSpawn' | 'finishAgentSpawn' | 'noteAgentChildExit' | 'noteChildLinked' | 'raiseAttention' | 'state' | 'pendingRestart' | 'agentId' | 'accountId' | keyof HomeParentFacts>;

type HomeParent = EventEmitter & SpawningParent & { _destroyed: boolean } & HomeParentListener & { readonly isOnAnotherMachine: true };
type ChildParent = Session | HomeParent;

const HOME_COUNTS_ITS_OWN_SPAWNS = Object.freeze({ liveChildren: 0, lifetimeSpawns: 0, inFlight: 0, depth: 0 });

function createHomeParent(facts: HomeParentFacts, listener: HomeParentListener): HomeParent {
  return Object.assign(new EventEmitter(), facts, listener, {
    isOnAnotherMachine: true as const,
    agentId: '',
    accountId: null,
    state: STATES.RUNNING,
    _destroyed: false,
    pendingRestart: false,
    agentSpawnBudget: () => ({ ...HOME_COUNTS_ITS_OWN_SPAWNS }),
    beginAgentSpawn: () => {},
    finishAgentSpawn: () => {},
    noteAgentChildExit: () => {},
    noteChildLinked: () => () => {},
    raiseAttention: () => {
      listener.onWorktreeKept();
      return { ok: true as const, pending: false };
    },
  });
}

function endHomeParent(parent: HomeParent): void {
  parent._destroyed = true;
}

function isHomeParent(parent: ChildParent): parent is HomeParent {
  return 'isOnAnotherMachine' in parent;
}

export { createHomeParent, endHomeParent, isHomeParent };
export type { ChildParent, HomeParent, HomeParentFacts };
