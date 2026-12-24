import { clock } from '../../shared/clock.ts';
import type { ChildNewsFrame, MachineChildFrame } from '../../shared/contracts/machines.ts';
import { acceptNews, withNewsApplied } from '../core/placed-child-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

const MAX_EARLY_FRAMES = 50;

function createPlacementNews({ channelsByChildId, machines, logger }: AgentApiRuntime, { post }: ChildChannels, { endPlacement, owedCloses, placementByChildId }: PlacementStore) {
  const machineIdsWithDroppedNews = new Set<string>();

  function loseChild(placement: Placement, reason: string): void {
    post(placement.childId, 'toParent', { author: 'glimmervoid', text: `${placement.childName} ${reason}`, at: clock.nowMs(), wakes: true, stopReason: 'lost' });
    endPlacement(placement);
  }

  function applyNews(placement: Placement, frame: ChildNewsFrame): void {
    const news = acceptNews(placement.progress, frame, placement.machineName, clock.nowMs());
    placement.progress = news.progress;
    const channel = channelsByChildId.get(placement.childId);
    if (channel) channelsByChildId.set(placement.childId, withNewsApplied(channel, news));
    if (news.entry !== null) post(placement.childId, 'toParent', news.entry);
    if (!frame.hasEnded) return;
    if (frame.isWorktreeKept) placement.parent.raiseAttention('child-kept', `${placement.childName}, a session this one spawned on ${placement.machineName}, ended holding unpushed work: its worktree is kept on that machine`);
    endPlacement(placement);
    owedCloses.owe(placement.machineId, placement.childId);
  }

  function noteDroppedNews(machineId: string, childId: string): void {
    if (machineIdsWithDroppedNews.has(machineId)) return;
    machineIdsWithDroppedNews.add(machineId);
    logger.warn(`[placed-children] ${machineId} sent news for ${childId}, which this Glimmervoid did not place there; dropped it and will drop more without a note`);
  }

  function takeNews(machineId: string, frame: ChildNewsFrame): void {
    const placement = placementByChildId.get(frame.childId);
    if (placement?.machineId !== machineId) {
      noteDroppedNews(machineId, frame.childId);
      if (placement === undefined && frame.hasEnded) owedCloses.owe(machineId, frame.childId);
      return;
    }
    if (placement.phase === 'placed') {
      applyNews(placement, frame);
      return;
    }
    if (placement.phase === 'asking' && placement.earlyFrames.length < MAX_EARLY_FRAMES) placement.earlyFrames.push(frame);
    if (placement.phase === 'ended' && frame.hasEnded) owedCloses.owe(machineId, frame.childId);
  }

  function takeListing(machineId: string, listedChildIds: ReadonlySet<string>): void {
    for (const placement of placementByChildId.values()) {
      if (placement.machineId !== machineId || placement.phase !== 'placed' || listedChildIds.has(placement.childId)) continue;
      loseChild(placement, `is no longer running on ${placement.machineName}: Glimmervoid restarted there. Work it pushed is on origin.`);
    }
  }

  function takeFrame(machineId: string, frame: MachineChildFrame): void {
    if (frame.type === 'children-listed') {
      takeListing(machineId, new Set(frame.childIds));
      return;
    }
    takeNews(machineId, frame);
  }

  function forgetMachine(machineId: string): void {
    owedCloses.forget(machineId);
    machineIdsWithDroppedNews.delete(machineId);
    for (const placement of placementByChildId.values()) {
      if (placement.machineId === machineId && placement.phase === 'placed') loseChild(placement, `can no longer be reached: ${placement.machineName} was removed from this Glimmervoid. The session keeps running there.`);
    }
  }

  machines?.events.on('childFrame', takeFrame);
  machines?.events.on('change', ({ entry }) => owedCloses.pay(entry.id));
  machines?.events.on('removed', forgetMachine);

  return { takeNews };
}

type PlacementNews = ReturnType<typeof createPlacementNews>;

export { createPlacementNews };
export type { PlacementNews };
