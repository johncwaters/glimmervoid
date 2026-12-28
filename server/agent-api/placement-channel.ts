import type { Session } from '../../session/sessions.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import { STATES } from '../../shared/states.ts';
import type { ChildChannels } from './child-channels.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

function createPlacementChannels({ openPlacedChannel }: ChildChannels, { forgetPlacement, markPlaced, noteProgress, owedCloses, placementByChildId, saveRecord, sessionOf }: PlacementStore) {
  const parentsWatchedForTeardown = new WeakSet<Session>();

  function forgetPlacementsAtTeardownOf(parent: Session): void {
    if (parentsWatchedForTeardown.has(parent)) return;
    parentsWatchedForTeardown.add(parent);
    parent.once('teardown', ({ cause }: { cause: SessionEndCause }) => {
      if (cause === 'server_stopped') return;
      for (const placement of placementByChildId.values()) {
        if (placement.parent !== parent) continue;
        if (placement.holder === 'machine' || placement.holder === 'closing') owedCloses.owe(placement.machineId, placement.childId);
        forgetPlacement(placement);
      }
      saveRecord();
    });
  }

  function openChannelOf(placement: Placement): void {
    const { childId, childName, parent } = placement;
    openPlacedChannel(parent, childId, childName, {
      get name() { return sessionOf(placement)?.name ?? childName; },
      get state() { return placement.phase === 'ended' ? STATES.DONE : STATES.RUNNING; },
      get _destroyed() { return placement.phase === 'ended'; },
    }, () => noteProgress(placement));
    markPlaced(placement);
    forgetPlacementsAtTeardownOf(parent);
  }

  return { openChannelOf };
}

type PlacementChannels = ReturnType<typeof createPlacementChannels>;

export { createPlacementChannels };
export type { PlacementChannels };
