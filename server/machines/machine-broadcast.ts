import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { HomeRepository, LinkedMachine, MachineUpdateNotice, MachineView, MachineViewEntry } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import { linkedMachineStateOf, negotiatedProtocolOf, protocolRangeOf, shownReasonOf } from './core/machine-link-core.ts';
import { canWake } from './core/machine-power-core.ts';
import { updateDirectionOf } from './core/machine-update-core.ts';
import { createSessionOwners } from './core/session-owner-core.ts';
import { createSentRows } from './core/session-summary-core.ts';
import type { MachineAlerts } from './machine-alerts.ts';
import type { MachineRegistry } from './machine-registry.ts';

type MachinesSnapshot = UnsentServerMessageOf<'machines-snapshot'>;
type MachineFrame = UnsentServerMessageOf<'home-repositories'> | UnsentServerMessageOf<'machine-changed'> | UnsentServerMessageOf<'machine-removed'>;

const RELAY_GAP_MS = 1000;

function linkedMachineOf(view: MachineView, liveNotice: MachineUpdateNotice | null): LinkedMachine {
  const negotiatedProtocol = negotiatedProtocolOf(view.info, protocolRangeOf(view));
  const rawState = linkedMachineStateOf(view);
  const isUnnegotiatedConnected = rawState === 'connected' && negotiatedProtocol === null;
  const state = isUnnegotiatedConnected ? 'unreachable' : rawState;
  const reason = isUnnegotiatedConnected ? { code: 'not-understood' as const } : shownReasonOf(view);
  const skew = state === 'connected' ? updateDirectionOf(view) : null;
  const updateNotice = liveNotice ?? (skew === null ? null : { direction: skew, state: 'idle' as const, detail: null });
  return {
    id: view.entry.id,
    name: view.entry.name,
    state,
    reason,
    isPartial: view.isPartial,
    canWake: canWake(view),
    ...(view.entry.url === null ? { canOpenFrame: false } : {}),
    ...(negotiatedProtocol === null ? {} : { negotiatedProtocol }),
    ...(updateNotice === null ? {} : { updateNotice }),
  };
}

function createMachineRelay({ broadcast, raiseAlerts, updateNoticeOf }: {
  broadcast: (frame: MachineFrame) => void;
  raiseAlerts: (machine: Pick<MachineViewEntry, 'id' | 'name'>) => boolean;
  updateNoticeOf: (machineId: string) => MachineUpdateNotice | null;
}) {
  const sentRows = createSentRows();
  let sentHeaderText = '';
  let sentSessionIds: readonly string[] = [];
  let relayedView: MachineView | null = null;
  let waitingView: MachineView | null = null;
  let gapTimer: NodeJS.Timeout | null = null;

  function frameOf(view: MachineView): MachineFrame | null {
    const machine = linkedMachineOf(view, updateNoticeOf(view.entry.id));
    const headerText = JSON.stringify(machine);
    const sessionIds = view.sessions.map((session) => session.id);
    for (const sessionId of new Set([...sentSessionIds, ...sessionIds])) sentRows.noteChanged(sessionId);
    const { changed, removedIds } = sentRows.takeChanged(view.sessions);
    const isUnchanged = headerText === sentHeaderText && changed.length === 0 && removedIds.length === 0;
    sentHeaderText = headerText;
    sentSessionIds = sessionIds;
    return isUnchanged ? null : { type: 'machine-changed', machine, changed, removedIds };
  }

  function relay(view: MachineView): void {
    waitingView = view;
    if (gapTimer !== null) return;
    const frame = frameOf(view);
    relayedView = view;
    waitingView = null;
    if (frame !== null) broadcast(frame);
    const hasRaisedAlerts = raiseAlerts(view.entry);
    if (frame === null && !hasRaisedAlerts) return;
    gapTimer = unrefTimer(setTimeout(() => {
      gapTimer = null;
      if (waitingView !== null) relay(waitingView);
    }, RELAY_GAP_MS));
  }

  return {
    relay,
    relayedView: () => relayedView,
    stop: (): void => {
      waitingView = null;
      if (gapTimer !== null) clearTimeout(gapTimer);
    },
  };
}

interface MachineBroadcastOptions {
  registry: Pick<MachineRegistry, 'events' | 'list'>;
  readHomeRepositories: () => Promise<HomeRepository[]>;
  broadcast: (frame: MachineFrame) => void;
  alerts: MachineAlerts;
  updateNoticeOf?: (machineId: string) => MachineUpdateNotice | null;
}

function createMachineBroadcast({ registry, readHomeRepositories, broadcast, alerts, updateNoticeOf = () => null }: MachineBroadcastOptions) {
  const relayByMachineId = new Map<string, ReturnType<typeof createMachineRelay>>();

  const sessionOwners = createSessionOwners();
  const withOwnRows = (view: MachineView): MachineView => ({ ...view, sessions: sessionOwners.ownRowsOf(view.entry.id, view.sessions) });

  const raiseAlerts = (machine: Pick<MachineViewEntry, 'id' | 'name'>): boolean => alerts.raiseWaiting(machine, (sessionId) => sessionOwners.isOwnedBy(machine.id, sessionId));

  const relayFrame = (frame: MachineFrame): void => {
    broadcast(frame);
    alerts.recheckHeldAlerts();
  };

  let homeRepositories: HomeRepository[] = [];
  let repositoryReadCount = 0;

  async function relayHomeRepositories(): Promise<void> {
    if (registry.list().length === 0) return;
    repositoryReadCount += 1;
    const ownReadCount = repositoryReadCount;
    const latestRepositories = await readHomeRepositories();
    const isOutdated = ownReadCount !== repositoryReadCount || registry.list().length === 0;
    if (isOutdated || JSON.stringify(latestRepositories) === JSON.stringify(homeRepositories)) return;
    homeRepositories = latestRepositories;
    broadcast({ type: 'home-repositories', homeRepositories });
  }

  function noteHomeProjectsChanged(): void {
    relayHomeRepositories().catch((error: unknown) => console.warn(`[machines] this machine's repositories could not be read: ${errorMessage(error)}`));
  }

  registry.events.on('change', (view, frame) => {
    if (!relayByMachineId.has(view.entry.id)) noteHomeProjectsChanged();
    const machineRelay = relayByMachineId.get(view.entry.id) ?? createMachineRelay({ broadcast: relayFrame, raiseAlerts, updateNoticeOf });
    relayByMachineId.set(view.entry.id, machineRelay);
    alerts.noteFrame(view, frame);
    machineRelay.relay(withOwnRows(view));
  });

  registry.events.on('removed', (machineId) => {
    relayByMachineId.get(machineId)?.stop();
    relayByMachineId.delete(machineId);
    sessionOwners.release(machineId);
    broadcast({ type: 'machine-removed', id: machineId });
    alerts.forgetMachine(machineId);
    if (registry.list().length === 0) homeRepositories = [];
  });

  function noteMachineUpdateChanged(machineId: string): void {
    const view = registry.list().find(({ entry }) => entry.id === machineId);
    if (view === undefined) return;
    const machineRelay = relayByMachineId.get(machineId) ?? createMachineRelay({ broadcast: relayFrame, raiseAlerts, updateNoticeOf });
    relayByMachineId.set(machineId, machineRelay);
    machineRelay.relay(withOwnRows(view));
  }

  return {
    isSessionOf: sessionOwners.isOwnedBy,
    noteHomeProjectsChanged,
    noteMachineUpdateChanged,
    snapshotMessage: (): MachinesSnapshot | null => {
      const views = registry.list().map((view) => relayByMachineId.get(view.entry.id)?.relayedView() ?? withOwnRows(view));
      if (views.length === 0) return null;
      return { type: 'machines-snapshot', homeRepositories, machines: views.map((view) => ({ machine: linkedMachineOf(view, updateNoticeOf(view.entry.id)), sessions: view.sessions })) };
    },
    stop: (): void => { for (const machineRelay of relayByMachineId.values()) machineRelay.stop(); },
  };
}

export { createMachineBroadcast };
export type { MachineFrame };
