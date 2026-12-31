import { clock } from '../../shared/clock.ts';
import type { ChildNewsFrame, MachineChildFrame } from '../../shared/contracts/machines.ts';
import { acceptNews, withNewsApplied } from '../core/placed-child-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

const MAX_EARLY_FRAMES = 50;

function createDroppedNewsWarning(logger: AgentApiRuntime['logger']) {
  const warnedMachineIds = new Set<string>();

  return {
    forget: (machineId: string): void => { warnedMachineIds.delete(machineId); },
    warn: (machineId: string, childId: string): void => {
      if (warnedMachineIds.has(machineId)) return;
      warnedMachineIds.add(machineId);
      logger.warn(`[placed-children] ${machineId} sent news for ${childId}, which this Glimmervoid did not place there; dropped it and will drop more without a note`);
    },
  };
}

function isHeardFrom({ phase, isNewsPending }: Placement): boolean {
  return phase === 'placed' || isNewsPending;
}

function restartNoteOf({ phase, machineName }: Placement): string {
  const cause = phase === 'ended' ? 'it had ended, or was cut off when Glimmervoid restarted there' : 'Glimmervoid restarted there';
  return `is no longer running on ${machineName}: ${cause}. Anything it said that has not reached you is lost. Work it pushed is on origin.`;
}

function removalNoteOf({ phase, machineName }: Placement): string {
  const consequence = phase === 'ended' ? 'It had ended, or may still be running there. Anything it said that has not reached you stays there.' : 'The session keeps running there until you link that machine again, which closes it.';
  return `can no longer be reached: ${machineName} was removed from this Glimmervoid. ${consequence}`;
}

function isGivenUp(placement: Placement | undefined): boolean {
  return placement === undefined || placement.holder === 'gone' || placement.holder === 'nobody';
}

function isMatchingPlacementSource(machines: AgentApiRuntime['machines'], placement: Placement, machineId: string): boolean {
  if (placement.machineId !== machineId) return false;
  if (placement.linkKind !== 'hand') return true;
  return placement.handDeviceId !== undefined && machines?.handDeviceIdOf?.(machineId) === placement.handDeviceId;
}

function warnOfKeptWorktree({ childName, machineName, parent }: Placement): void {
  parent.raiseAttention('child-kept', `${childName}, a session this one spawned on ${machineName}, ended holding unpushed work: its worktree is kept on that machine`);
}

function createPlacementNews({ channelsByChildId, machines, logger }: AgentApiRuntime, { post }: ChildChannels, { endPlacement, noteProgress, owedCloses, placementByChildId, record }: PlacementStore) {
  const droppedNews = createDroppedNewsWarning(logger);

  function loseChild(placement: Placement, reason: string): void {
    post(placement.childId, 'toParent', { author: 'glimmervoid', text: `${placement.childName} ${reason}`, at: clock.nowMs(), wakes: true, stopReason: 'lost' });
    endPlacement(placement);
    placement.holder = 'gone';
    placement.isNewsPending = false;
    noteProgress(placement);
  }

  function applyNews(placement: Placement, frame: ChildNewsFrame): void {
    const news = acceptNews(placement.progress, frame, placement.machineName, clock.nowMs());
    placement.progress = news.progress;
    const channel = channelsByChildId.get(placement.childId);
    if (channel) channelsByChildId.set(placement.childId, withNewsApplied(channel, news));
    if (channel && news.entry !== null) {
      placement.machineSeqByHomeSeq.set(channel.toParent.nextSeq, news.progress.lastSeq);
      post(placement.childId, 'toParent', news.entry);
    }
    if (frame.hasEnded) {
      if (frame.isWorktreeKept) warnOfKeptWorktree(placement);
      placement.isNewsPending = false;
      endPlacement(placement);
    }
    noteProgress(placement);
  }

  function takeNews(machineId: string, frame: ChildNewsFrame): void {
    const placement = placementByChildId.get(frame.childId);
    if (placement === undefined || !isMatchingPlacementSource(machines, placement, machineId)) {
      droppedNews.warn(machineId, frame.childId);
      if (placement === undefined && frame.hasEnded && record.isComplete()) owedCloses.owe(machineId, frame.childId);
      return;
    }
    if (isHeardFrom(placement)) {
      applyNews(placement, frame);
      return;
    }
    if (placement.phase === 'asking' && placement.earlyFrames.length < MAX_EARLY_FRAMES) placement.earlyFrames.push(frame);
    if (frame.hasEnded && isGivenUp(placement)) owedCloses.owe(machineId, frame.childId);
  }

  function takeListing(machineId: string, listedChildIds: ReadonlySet<string>): void {
    for (const placement of placementByChildId.values()) {
      if (!isMatchingPlacementSource(machines, placement, machineId) || !isHeardFrom(placement) || listedChildIds.has(placement.childId)) continue;
      loseChild(placement, restartNoteOf(placement));
    }
    if (!record.isComplete()) return;
    for (const childId of listedChildIds) if (isGivenUp(placementByChildId.get(childId))) owedCloses.owe(machineId, childId);
  }

  function takeFrame(machineId: string, frame: MachineChildFrame): void {
    if (frame.type === 'child-news') takeNews(machineId, frame);
    if (frame.type === 'children-listed') takeListing(machineId, new Set(frame.childIds));
  }

  function forgetMachine(machineId: string): void {
    owedCloses.forget(machineId);
    droppedNews.forget(machineId);
    for (const placement of placementByChildId.values()) {
      if (placement.machineId === machineId && isHeardFrom(placement)) loseChild(placement, removalNoteOf(placement));
    }
  }

  machines?.events.on('childFrame', takeFrame);
  machines?.events.on('change', ({ entry }) => owedCloses.pay(entry.id));
  machines?.events.on('removed', forgetMachine);

  return { forgetMachine, losePlacement: (placement: Placement): void => { if (isHeardFrom(placement)) loseChild(placement, removalNoteOf(placement)); }, takeNews };
}

type PlacementNews = ReturnType<typeof createPlacementNews>;

export { createPlacementNews };
export type { PlacementNews };
