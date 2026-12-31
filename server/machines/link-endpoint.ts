import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import type { Session } from '../../session/sessions.ts';
import { HOME_VAULT_MIN_PROTOCOL, LINKED_HOME_PROTOCOL_HEADER, MACHINE_INFO_ROUTE, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import type { MachineChildFrame, MachineFeedFrame, MachineInfo, MachineVaultFrame } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { decideControlSend } from '../core/control-send-core.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { createFeedFrames, listingOf } from './core/session-summary-core.ts';
import type { KnownSessionFacts, SessionListing } from './core/session-summary-core.ts';
import { isSameHome, linkedHomeOf } from './linked-home-requests.ts';
import type { LinkedHome } from './linked-home-requests.ts';

interface ChildNewsReplay {
  nextFrame(): MachineChildFrame | null;
  listedFrame(): MachineChildFrame;
}

interface ChildNewsSource {
  startReplay(home: LinkedHome): ChildNewsReplay | null;
}

const BYTES_PER_MB = 1024 * 1024;

interface MachineLinkEndpointOptions extends KnownSessionFacts {
  listSessions: () => Session[];
  savedConfigSettled: () => Promise<unknown>;
  nextSessionWakeAt: () => number | null;
  build: string;
  isRemoteRequest: (request: IncomingMessage) => boolean;
  isDeviceTrusted: (deviceId: string) => boolean;
  childNews: ChildNewsSource;
  onVaultHomeJoined: (home: LinkedHome) => void;
}

type MachineFacts = Pick<MachineInfo, 'liveSessionCount' | 'nextSessionWakeAt'>;

interface FeedBroadcastOptions {
  listSummaries: () => SessionListing;
  machineFacts: () => MachineFacts;
  readMachineInfo: () => Promise<MachineInfo>;
  savedConfigSettled: () => Promise<unknown>;
  isDeviceTrusted: (deviceId: string) => boolean;
  childNews: ChildNewsSource;
  onVaultHomeJoined?: (home: LinkedHome) => void;
  serializeFeedFrame?: (frame: MachineFeedFrame) => string;
  serializeChildFrame?: (frame: MachineChildFrame) => string;
}

function holdsVaultForMachines(request: IncomingMessage): boolean {
  return Number(request.headers[LINKED_HOME_PROTOCOL_HEADER]) >= HOME_VAULT_MIN_PROTOCOL;
}

function sendSerializedFrame(feed: WebSocket, frameType: string, payload: string): void {
  if (feed.readyState !== WebSocket.OPEN) return;
  if (decideControlSend({ bufferedAmount: feed.bufferedAmount, type: frameType }).action === 'close') {
    feed.terminate();
    return;
  }
  feed.send(payload);
}

function sendSerializedAndWait(feed: WebSocket, payload: string): Promise<void> {
  return new Promise((resolve) => { feed.send(payload, () => resolve()); });
}

async function deliverReplay(feed: WebSocket, replay: ChildNewsReplay, serializeChildFrame: (frame: MachineChildFrame) => string, startLiveNews: () => void): Promise<void> {
  for (let frame = replay.nextFrame(); frame !== null; frame = replay.nextFrame()) {
    await sendSerializedAndWait(feed, serializeChildFrame(frame));
    if (feed.readyState !== WebSocket.OPEN) return;
  }
  const listedFrame = replay.listedFrame();
  sendSerializedFrame(feed, listedFrame.type, serializeChildFrame(listedFrame));
  startLiveNews();
}

function createHomeFeeds(serializeChildFrame: (frame: MachineChildFrame) => string) {
  const homeByFeed = new Map<WebSocket, LinkedHome>();
  const vaultHomeByFeed = new Map<WebSocket, LinkedHome>();
  return {
    add: (feed: WebSocket, home: LinkedHome, isVaultHome: boolean): void => {
      homeByFeed.set(feed, home);
      if (isVaultHome) vaultHomeByFeed.set(feed, home);
    },
    remove: (feed: WebSocket): void => {
      homeByFeed.delete(feed);
      vaultHomeByFeed.delete(feed);
    },
    isVaultHomeConnected: (home: LinkedHome): boolean => [...vaultHomeByFeed.values()].some((vaultHome) => isSameHome(vaultHome, home)),
    send: (home: LinkedHome, frame: MachineChildFrame | MachineVaultFrame): void => {
      const payload = frame.type === 'vault-ask' ? JSON.stringify(frame) : serializeChildFrame(frame);
      for (const [feed, feedHome] of homeByFeed) if (isSameHome(feedHome, home)) sendSerializedFrame(feed, frame.type, payload);
    },
  };
}

function createFeedBroadcast(options: FeedBroadcastOptions) {
  const { listSummaries, machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted, childNews, onVaultHomeJoined, serializeFeedFrame = (frame: MachineFeedFrame) => JSON.stringify(frame), serializeChildFrame = (frame: MachineChildFrame) => JSON.stringify(frame) } = options;
  const deviceIdByFeed = new Map<WebSocket, string>();
  const homeFeeds = createHomeFeeds(serializeChildFrame);
  const feedFrames = createFeedFrames(randomUUID());
  let sentMachineFacts = '';
  let isFlushScheduled = false;

  function closeUntrustedFeeds(): void {
    for (const [feed, deviceId] of deviceIdByFeed) if (!isDeviceTrusted(deviceId)) feed.terminate();
  }

  async function flushRows(): Promise<void> {
    isFlushScheduled = false;
    closeUntrustedFeeds();
    const changedInfo = JSON.stringify(machineFacts()) === sentMachineFacts ? undefined : await readMachineInfo();
    sentMachineFacts = JSON.stringify(machineFacts());
    const frame = feedFrames.nextFrame(changedInfo, listSummaries());
    if (frame === null) return;
    const serialized = serializeFeedFrame(frame);
    for (const feed of deviceIdByFeed.keys()) sendSerializedFrame(feed, frame.type, serialized);
    const sentSummaries = frame.type === 'rows' ? frame.changed : frame.sessions;
    if (sentSummaries.length > 0) await resendOnceWorkTimesAreSaved(sentSummaries);
  }

  async function resendOnceWorkTimesAreSaved(sentSummaries: SessionListing['sessions']): Promise<void> {
    await savedConfigSettled();
    setImmediate(() => { for (const { id } of sentSummaries) noteSessionChanged(id); });
  }

  function noteSessionChanged(sessionId: string): void {
    if (deviceIdByFeed.size === 0) return;
    feedFrames.noteChanged(sessionId);
    if (isFlushScheduled) return;
    isFlushScheduled = true;
    setImmediate(() => { flushRows().catch((error: unknown) => console.warn(`[machines] the session feed failed: ${errorMessage(error)}`)); });
  }

  async function join(feed: WebSocket, deviceId: string, home: LinkedHome | null, isVaultHome = false): Promise<void> {
    feed.once('close', () => {
      deviceIdByFeed.delete(feed);
      homeFeeds.remove(feed);
    });
    const machineInfo = await readMachineInfo();
    if (feed.readyState !== WebSocket.OPEN) return;
    if (!isDeviceTrusted(deviceId)) { feed.terminate(); return; }
    sentMachineFacts = '';
    const summaryFrame = feedFrames.firstFrame(machineInfo, listSummaries());
    sendSerializedFrame(feed, summaryFrame.type, serializeFeedFrame(summaryFrame));
    deviceIdByFeed.set(feed, deviceId);
    const replay = home === null ? null : childNews.startReplay(home);
    if (home !== null && replay !== null) await deliverReplay(feed, replay, serializeChildFrame, () => {
      homeFeeds.add(feed, home, isVaultHome);
      if (isVaultHome) onVaultHomeJoined?.(home);
    });
  }

  function sendToHome(home: LinkedHome, frame: MachineChildFrame | MachineVaultFrame): void {
    closeUntrustedFeeds();
    homeFeeds.send(home, frame);
  }

  return { join, noteSessionChanged, closeUntrustedFeeds, sendToHome, isVaultHomeConnected: homeFeeds.isVaultHomeConnected };
}

function createMachineLinkEndpoint({ listSessions, lastWorkedAtOf, repositoryKeyOf, alertOf, savedConfigSettled, nextSessionWakeAt, build, isRemoteRequest, isDeviceTrusted, childNews, onVaultHomeJoined }: MachineLinkEndpointOptions) {
  const feedServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const heartbeat = createHeartbeat({ servers: [feedServer] });
  const machineFacts = (): MachineFacts => ({
    liveSessionCount: listSessions().filter((session) => session.hasLivePty).length,
    nextSessionWakeAt: nextSessionWakeAt(),
  });

  async function readMachineInfo(): Promise<MachineInfo> {
    const memory = await readMemoryHeadroom();
    const memoryAvailableMb = memory.ok ? Math.round(memory.headroomBytes / BYTES_PER_MB) : null;
    return { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION, name: os.hostname(), build, memoryAvailableMb, ...machineFacts() };
  }

  const broadcast = createFeedBroadcast({
    listSummaries: () => listingOf(listSessions(), { lastWorkedAtOf, repositoryKeyOf, alertOf }),
    machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted, childNews, onVaultHomeJoined,
  });

  return {
    noteSessionChanged: broadcast.noteSessionChanged,
    closeUntrustedFeeds: broadcast.closeUntrustedFeeds,
    sendToHome: broadcast.sendToHome,
    isVaultHomeConnected: broadcast.isVaultHomeConnected,
    mountRoutes: (app: Express): void => {
      app.get(MACHINE_INFO_ROUTE, (request, response, next) => {
        if (!isRemoteRequest(request)) {
          response.status(404).json({ error: 'answered on the remote listener only' });
          return;
        }
        response.setHeader('Cache-Control', 'no-store');
        readMachineInfo().then((machineInfo) => response.json(machineInfo)).catch(next);
      });
    },
    acceptFeed: (request: IncomingMessage, socket: Duplex, head: Buffer, deviceId: string): void => {
      feedServer.handleUpgrade(request, socket, head, (feed) => {
        heartbeat.track(feed);
        heartbeat.start();
        feed.on('error', () => feed.terminate());
        broadcast.join(feed, deviceId, linkedHomeOf(request, deviceId), holdsVaultForMachines(request)).catch((error: unknown) => {
          console.warn(`[machines] a session feed could not start: ${errorMessage(error)}`);
          feed.terminate();
        });
      });
    },
    stop: (): void => {
      heartbeat.stop();
      for (const feed of feedServer.clients) feed.terminate();
      feedServer.close();
    },
  };
}

export { createFeedBroadcast, createMachineLinkEndpoint };
export type { ChildNewsReplay, ChildNewsSource, MachineFacts };
