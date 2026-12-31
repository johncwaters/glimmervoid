import { clock } from '../../shared/clock.ts';
import type { MachineView, StoredPlacement } from '../../shared/contracts/machines.ts';
import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { newsProgressAt } from '../core/placed-child-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import type { PlacementChannels } from './placement-channel.ts';
import type { PlacementNews } from './placement-news.ts';
import type { Placement, PlacementStore } from './placement-store.ts';

const HAND_RECONNECT_GRACE_MS = 60_000;

interface HandGraceSlot {
  machineId: string;
  expectedDeviceId: string;
  placements: Placement[];
  timer: TimerHandle;
}

function closeWhenParentCannotResume(placement: Placement, closeOnMachine: PlacementStore['closeOnMachine']): void {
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

function isMatchingHandView(machines: AgentApiRuntime['machines'], view: MachineView, expectedDeviceId: string): boolean {
  return view.entry.url === null && machines?.handDeviceIdOf?.(view.entry.id) === expectedDeviceId;
}

function clearGraceSlot(graceBySlot: Map<string, HandGraceSlot>, slotId: string, cancelTimer: ClearTimeoutFn): HandGraceSlot | null {
  const grace = graceBySlot.get(slotId);
  if (grace === undefined) return null;
  graceBySlot.delete(slotId);
  cancelTimer(grace.timer);
  return grace;
}

function loseGraceSlot(grace: HandGraceSlot, losePlacement: PlacementNews['losePlacement']): void {
  for (const placement of grace.placements) losePlacement(placement);
}

function createHandReconnectGrace(
  { machines, setTimeoutFn, clearTimeoutFn }: Pick<AgentApiRuntime, 'machines' | 'setTimeoutFn' | 'clearTimeoutFn'>,
  { viewOf }: Pick<PlacementStore, 'viewOf'>,
  { losePlacement }: Pick<PlacementNews, 'losePlacement'>,
) {
  const graceBySlot = new Map<string, HandGraceSlot>();
  let listenerState: 'idle' | 'attached' = 'idle';

  function detachIfIdle(): void {
    if (graceBySlot.size > 0 || listenerState !== 'attached' || machines === null) return;
    listenerState = 'idle';
    machines.events.off('change', onMachineChanged);
    machines.events.off('removed', onMachineRemoved);
    machines.events.off('trustChanged', onTrustChanged);
  }

  function onMachineChanged(view: MachineView): void {
    for (const [slotId, grace] of [...graceBySlot]) {
      if (grace.machineId !== view.entry.id) continue;
      clearGraceSlot(graceBySlot, slotId, clearTimeoutFn);
      if (!isMatchingHandView(machines, view, grace.expectedDeviceId)) loseGraceSlot(grace, losePlacement);
    }
    detachIfIdle();
  }

  function onMachineRemoved(machineId: string): void {
    for (const [slotId, grace] of [...graceBySlot]) if (grace.machineId === machineId) clearGraceSlot(graceBySlot, slotId, clearTimeoutFn);
    detachIfIdle();
  }

  function onTrustChanged(): void {
    for (const [slotId, grace] of [...graceBySlot]) {
      if (machines?.isDeviceTrusted?.(grace.expectedDeviceId) === true) continue;
      clearGraceSlot(graceBySlot, slotId, clearTimeoutFn);
      loseGraceSlot(grace, losePlacement);
    }
    detachIfIdle();
  }

  function waitForHand(placement: Placement, expectedDeviceId: string): void {
    if (machines === null) { losePlacement(placement); return; }
    const slotId = `${placement.machineId}\0${expectedDeviceId}`;
    const existing = graceBySlot.get(slotId);
    if (existing !== undefined) { existing.placements.push(placement); return; }
    if (listenerState === 'idle') {
      listenerState = 'attached';
      machines.events.on('change', onMachineChanged);
      machines.events.on('removed', onMachineRemoved);
      machines.events.on('trustChanged', onTrustChanged);
    }
    const timer = unrefTimer(setTimeoutFn(() => {
      const expired = graceBySlot.get(slotId);
      graceBySlot.delete(slotId);
      detachIfIdle();
      if (expired === undefined) return;
      const view = viewOf(expired.machineId);
      if (view === undefined || !isMatchingHandView(machines, view, expired.expectedDeviceId)) loseGraceSlot(expired, losePlacement);
    }, HAND_RECONNECT_GRACE_MS));
    graceBySlot.set(slotId, { machineId: placement.machineId, expectedDeviceId, placements: [placement], timer });
  }

  return { waitForHand };
}

function reconcileAdoptedPlacement({ placement, machines, viewOf, losePlacement, waitForHand }: {
  placement: Placement;
  machines: AgentApiRuntime['machines'];
  viewOf: PlacementStore['viewOf'];
  losePlacement: PlacementNews['losePlacement'];
  waitForHand: (placement: Placement, expectedDeviceId: string) => void;
}): void {
  if (placement.phase === 'ended' && !placement.isNewsPending) return;
  const currentView = viewOf(placement.machineId);
  if (placement.linkKind === 'hand') {
    if (placement.handDeviceId === undefined) { losePlacement(placement); return; }
    if (currentView !== undefined) {
      if (!isMatchingHandView(machines, currentView, placement.handDeviceId)) losePlacement(placement);
      return;
    }
    if (machines?.isDeviceTrusted?.(placement.handDeviceId) === true) {
      waitForHand(placement, placement.handDeviceId);
      return;
    }
    losePlacement(placement);
    return;
  }
  if (currentView === undefined || currentView.entry.url === null) losePlacement(placement);
}

function reconcileAdoptedMachines({ storedPlacements, adoptedPlacements, machines, viewOf, forgetMachine, losePlacement, waitForHand }: {
  storedPlacements: readonly StoredPlacement[];
  adoptedPlacements: readonly Placement[];
  machines: AgentApiRuntime['machines'];
  viewOf: PlacementStore['viewOf'];
  forgetMachine: PlacementNews['forgetMachine'];
  losePlacement: PlacementNews['losePlacement'];
  waitForHand: (placement: Placement, expectedDeviceId: string) => void;
}): void {
  const adoptedMachineIds = new Set<string>();
  for (const placement of adoptedPlacements) {
    adoptedMachineIds.add(placement.machineId);
    reconcileAdoptedPlacement({ placement, machines, viewOf, losePlacement, waitForHand });
  }
  for (const machineId of new Set(storedPlacements.map((stored) => stored.machineId))) {
    if (!adoptedMachineIds.has(machineId) && viewOf(machineId) === undefined) forgetMachine(machineId);
  }
}

function createPlacementAdoption(runtime: AgentApiRuntime, store: PlacementStore, { openChannelOf }: PlacementChannels, news: PlacementNews, postNote: ChildChannels['post']) {
  const { channelsByChildId, listAllSessions, logger, machines } = runtime;
  const { closeOnMachine, endPlacement, hold, record, saveRecord, viewOf } = store;
  const { forgetMachine, losePlacement } = news;
  const { waitForHand } = createHandReconnectGrace(runtime, store, news);

  function endHomeEgressOnRestart(placement: Placement): void {
    postNote(placement.childId, 'toParent', {
      author: 'glimmervoid',
      text: `${placement.childName} on ${placement.machineName} stopped when this Glimmervoid restarted, because its ephemeral home-subscription egress grant ended. Spawn a new session if more work is needed.`,
      at: clock.nowMs(),
      wakes: true,
      stopReason: 'lost',
    });
    endPlacement(placement);
    closeOnMachine(placement);
  }

  function adoptStoredPlacements(): void {
    const parentById = new Map(listAllSessions().map((session) => [session.id, session]));
    const storedPlacements = record.load();
    const adoptedPlacements: Placement[] = [];
    for (const { parentId, readThroughSeq, machineDroppedCount, unreadDroppedCount, hasEnded, ...identity } of storedPlacements) {
      const parent = parentById.get(parentId);
      if (parent === undefined || parent.resumeSessionId === null) {
        logger.warn(`[placed-children] ${identity.childName} on ${identity.machineName} is closed once that machine connects: the session that started it did not come back`);
        continue;
      }
      const placement = hold(identity, parent, 'placed', { ...newsProgressAt(clock.nowMs()), lastSeq: readThroughSeq, machineDroppedCount });
      adoptedPlacements.push(placement);
      parent.finishAgentSpawn();
      Object.assign(placement, { unreadDroppedCount, isNewsPending: hasEnded });
      if (hasEnded) endPlacement(placement);
      openChannelOf(placement);
      const channel = channelsByChildId.get(identity.childId);
      if (channel) channelsByChildId.set(identity.childId, { ...channel, toParent: { ...channel.toParent, droppedCount: unreadDroppedCount } });
      if (identity.isHomeEgress === true && !hasEnded) {
        endHomeEgressOnRestart(placement);
        continue;
      }
      closeWhenParentCannotResume(placement, closeOnMachine);
    }
    reconcileAdoptedMachines({ storedPlacements, adoptedPlacements, machines, viewOf, forgetMachine, losePlacement, waitForHand });
    saveRecord();
  }

  return { adoptStoredPlacements };
}

export { createPlacementAdoption };
