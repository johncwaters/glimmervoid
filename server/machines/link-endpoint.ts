import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import type { Session } from '../../session/sessions.ts';
import { HOME_RUN_HEADER, HomeRunId, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import type { MachineChildFrame, MachineFeedFrame, MachineInfo } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { decideControlSend } from '../core/control-send-core.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { createFeedFrames, listingOf } from './core/session-summary-core.ts';
import type { KnownSessionFacts, SessionListing } from './core/session-summary-core.ts';

interface ChildNewsReplay {
  nextFrame(): MachineChildFrame | null;
  listedFrame(): MachineChildFrame;
}

interface ChildNewsSource {
  startReplay(deviceId: string, homeRunId: string): ChildNewsReplay | null;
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
}

type MachineFacts = Pick<MachineInfo, 'liveSessionCount' | 'nextSessionWakeAt'>;

interface FeedBroadcastOptions {
  listSummaries: () => SessionListing;
  machineFacts: () => MachineFacts;
  readMachineInfo: () => Promise<MachineInfo>;
  savedConfigSettled: () => Promise<unknown>;
  isDeviceTrusted: (deviceId: string) => boolean;
  childNews: ChildNewsSource;
}

function sendFrame(feed: WebSocket, frame: MachineFeedFrame | MachineChildFrame): void {
  if (feed.readyState !== WebSocket.OPEN) return;
  if (decideControlSend({ bufferedAmount: feed.bufferedAmount, type: frame.type }).action === 'close') {
    feed.terminate();
    return;
  }
  feed.send(JSON.stringify(frame));
}

function sendAndWait(feed: WebSocket, frame: MachineChildFrame): Promise<void> {
  return new Promise((resolve) => { feed.send(JSON.stringify(frame), () => resolve()); });
}

function createFeedBroadcast({ listSummaries, machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted, childNews }: FeedBroadcastOptions) {
  const deviceIdByFeed = new Map<WebSocket, string>();
  const feedsWithReplayedNews = new WeakSet<WebSocket>();
  const feedFrames = createFeedFrames();
  let sentMachineFacts = '';
  let isFlushScheduled = false;

  function closeUntrustedFeeds(): void {
    for (const [feed, deviceId] of deviceIdByFeed) {
      if (!isDeviceTrusted(deviceId)) feed.terminate();
    }
  }

  async function flushRows(): Promise<void> {
    isFlushScheduled = false;
    closeUntrustedFeeds();
    const changedInfo = JSON.stringify(machineFacts()) === sentMachineFacts ? undefined : await readMachineInfo();
    sentMachineFacts = JSON.stringify(machineFacts());
    const frame = feedFrames.nextFrame(changedInfo, listSummaries());
    if (frame === null) return;
    for (const feed of deviceIdByFeed.keys()) sendFrame(feed, frame);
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

  async function join(feed: WebSocket, deviceId: string, homeRunId: string | null): Promise<void> {
    feed.once('close', () => { deviceIdByFeed.delete(feed); });
    const replay = homeRunId === null ? null : childNews.startReplay(deviceId, homeRunId);
    const machineInfo = await readMachineInfo();
    if (feed.readyState !== WebSocket.OPEN) return;
    if (!isDeviceTrusted(deviceId)) {
      feed.terminate();
      return;
    }
    sentMachineFacts = '';
    sendFrame(feed, feedFrames.firstFrame(machineInfo, listSummaries()));
    deviceIdByFeed.set(feed, deviceId);
    if (replay !== null) await replayChildNews(feed, replay);
  }

  async function replayChildNews(feed: WebSocket, replay: ChildNewsReplay): Promise<void> {
    for (let frame = replay.nextFrame(); frame !== null; frame = replay.nextFrame()) {
      await sendAndWait(feed, frame);
      if (feed.readyState !== WebSocket.OPEN) return;
    }
    sendFrame(feed, replay.listedFrame());
    feedsWithReplayedNews.add(feed);
  }

  function sendToDevice(deviceId: string, frame: MachineChildFrame): void {
    closeUntrustedFeeds();
    for (const [feed, feedDeviceId] of deviceIdByFeed) if (feedDeviceId === deviceId && feedsWithReplayedNews.has(feed)) sendFrame(feed, frame);
  }

  return { join, noteSessionChanged, closeUntrustedFeeds, sendToDevice };
}

function createMachineLinkEndpoint({ listSessions, lastWorkedAtOf, repositoryKeyOf, alertOf, savedConfigSettled, nextSessionWakeAt, build, isRemoteRequest, isDeviceTrusted, childNews }: MachineLinkEndpointOptions) {
  const feedServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const heartbeat = createHeartbeat({ servers: [feedServer] });
  const machineFacts = (): MachineFacts => ({
    liveSessionCount: listSessions().filter((session) => session.hasLivePty).length,
    nextSessionWakeAt: nextSessionWakeAt(),
  });

  async function readMachineInfo(): Promise<MachineInfo> {
    const memory = await readMemoryHeadroom();
    const memoryAvailableMb = memory.ok ? Math.round(memory.headroomBytes / BYTES_PER_MB) : null;
    return { protocol: MACHINE_LINK_PROTOCOL_VERSION, name: os.hostname(), build, memoryAvailableMb, ...machineFacts() };
  }

  const broadcast = createFeedBroadcast({
    listSummaries: () => listingOf(listSessions(), { lastWorkedAtOf, repositoryKeyOf, alertOf }),
    machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted, childNews,
  });

  return {
    noteSessionChanged: broadcast.noteSessionChanged,
    closeUntrustedFeeds: broadcast.closeUntrustedFeeds,
    sendToDevice: broadcast.sendToDevice,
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
        broadcast.join(feed, deviceId, HomeRunId.safeParse(request.headers[HOME_RUN_HEADER]).data ?? null).catch((error: unknown) => {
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

export { createMachineLinkEndpoint };
export type { ChildNewsReplay };
