import { clock } from '../../shared/clock.ts';
import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';
import { newsProgressAt } from '../core/placed-child-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { PlacementChannels } from './placement-channel.ts';
import type { PlacementNews } from './placement-news.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

function createPlacementAdoption({ channelsByChildId, listAllSessions, logger }: AgentApiRuntime, { closeOnMachine, endPlacement, hold, record, saveRecord, viewOf }: PlacementStore, { openChannelOf }: PlacementChannels, { forgetMachine }: PlacementNews) {
  function closeWhenParentCannotResume(placement: Placement): void {
    const { parent } = placement;
    const stopWatching = () => {
      parent.off('hook-event', stopWatching);
      parent.off('state-change', closeOnFailure);
    };
    const closeOnFailure = ({ to }: { to: SessionState }) => {
      if (to !== STATES.FAILED) return;
      stopWatching();
      closeOnMachine(placement);
    };
    parent.on('hook-event', stopWatching);
    parent.on('state-change', closeOnFailure);
  }

  function adoptStoredPlacements(): void {
    const parentById = new Map(listAllSessions().map((session) => [session.id, session]));
    const storedPlacements = record.load();
    for (const { parentId, readThroughSeq, machineDroppedCount, unreadDroppedCount, hasEnded, ...identity } of storedPlacements) {
      const parent = parentById.get(parentId);
      if (parent === undefined || parent.resumeSessionId === null) {
        logger.warn(`[placed-children] ${identity.childName} on ${identity.machineName} is closed once that machine connects: the session that started it did not come back`);
        continue;
      }
      const placement = hold(identity, parent, 'placed', { ...newsProgressAt(clock.nowMs()), lastSeq: readThroughSeq, machineDroppedCount });
      parent.finishAgentSpawn();
      Object.assign(placement, { unreadDroppedCount, isNewsPending: hasEnded });
      if (hasEnded) endPlacement(placement);
      openChannelOf(placement);
      const channel = channelsByChildId.get(identity.childId);
      if (channel) channelsByChildId.set(identity.childId, { ...channel, toParent: { ...channel.toParent, droppedCount: unreadDroppedCount } });
      closeWhenParentCannotResume(placement);
    }
    for (const machineId of new Set(storedPlacements.map((stored) => stored.machineId))) if (viewOf(machineId) === undefined) forgetMachine(machineId);
    saveRecord();
  }

  return { adoptStoredPlacements };
}

export { createPlacementAdoption };
