import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';

import type { MachineChildFrame, MachineEntry, MachineFeedFrame, ReceivedVaultFrame, MachineView } from '../../shared/contracts/machines.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { hasSameSleepFields } from './core/machine-power-core.ts';
import type { MachineCredentials } from './machine-credentials.ts';
import { createMachineLink } from './machine-link.ts';
import type { MachineLink } from './machine-link.ts';

function logOutcomes(machineId: string, link: MachineLink): void {
  let loggedOutcome = '';
  link.events.on('change', ({ state, problem }) => {
    const outcome = problem === null ? state : `${state}: it ${problem}`;
    if (state === 'connecting' || outcome === loggedOutcome) return;
    loggedOutcome = outcome;
    console.log(`[machines] ${machineId} is ${outcome}`);
  });
}

interface MachineLinksEvents {
  change: [view: MachineView, frame: MachineFeedFrame | null];
  childFrame: [machineId: string, frame: MachineChildFrame];
  vaultFrame: [machineId: string, frame: ReceivedVaultFrame];
  removed: [machineId: string];
  trustChanged: [];
  started: [link: MachineLink];
  stopped: [machineId: string];
}

function createMachineLinks({ credentials, homeId, isAsleep, ownBuild }: { credentials: MachineCredentials; homeId: () => string; isAsleep: (machineId: string) => boolean; ownBuild: string }) {
  const events = new EventEmitter<MachineLinksEvents>();
  const linkById = new Map<string, MachineLink>();
  const feeds = new Set<WebSocket>();
  const heartbeat = createHeartbeat({ servers: [{ clients: feeds }] });
  let isStopped = false;

  function trackFeed(feed: WebSocket): void {
    feeds.add(feed);
    heartbeat.track(feed);
    heartbeat.start();
    feed.once('close', () => { feeds.delete(feed); });
  }

  function startLink(entry: MachineEntry, previousView: MachineView | undefined): void {
    const failedSleep = previousView !== undefined && hasSameSleepFields(previousView.entry, entry) ? previousView.failedSleep : null;
    const link = createMachineLink({ entry, isAsleep: isAsleep(entry.id), failedSleep, readCredential: () => credentials.read(entry.id), homeId, ownBuild, trackFeed });
    logOutcomes(entry.id, link);
    link.events.on('change', (view, frame) => { events.emit('change', view, frame); });
    link.events.on('childFrame', (frame) => { events.emit('childFrame', entry.id, frame); });
    link.events.on('vaultFrame', (frame) => { events.emit('vaultFrame', entry.id, frame); });
    linkById.set(entry.id, link);
    events.emit('started', link);
    link.start();
  }

  function stopLink(machineId: string): void {
    linkById.get(machineId)?.stop();
    if (linkById.delete(machineId)) events.emit('stopped', machineId);
  }

  function reconcile(entries: readonly MachineEntry[]): void {
    if (isStopped) return;
    const entryById = new Map(entries.map((entry) => [entry.id, entry]));
    const previousViewById = new Map([...linkById].map(([machineId, link]) => [machineId, link.view()]));
    for (const [machineId, link] of [...linkById]) {
      const entry = entryById.get(machineId);
      if (entry === undefined || entry.url !== link.view().entry.url) stopLink(machineId);
      if (entry === undefined) events.emit('removed', machineId);
      if (entry !== undefined && linkById.has(machineId)) link.setEntry(entry);
      if (entry === undefined && !credentials.forget(machineId)) console.warn(`[machines] ${machineId} was removed, but its credential could not be deleted`);
    }
    for (const entry of entries) {
      if (!linkById.has(entry.id)) startLink(entry, previousViewById.get(entry.id));
    }
  }

  return {
    events,
    reconcile,
    stopLink,
    linkOf: (machineId: string): MachineLink | undefined => linkById.get(machineId),
    views: (): MachineView[] => [...linkById.values()].map((link) => link.view()),
    isStopped: (): boolean => isStopped,
    stop: (): void => {
      isStopped = true;
      heartbeat.stop();
      for (const machineId of [...linkById.keys()]) stopLink(machineId);
    },
  };
}

type MachineLinks = ReturnType<typeof createMachineLinks>;

export { createMachineLinks };
export type { MachineLinks };
