import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import type { Session } from '../../session/sessions.ts';
import { MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineInfo, SessionSummary } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { decideControlSend } from '../core/control-send-core.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { createSentRows, summaryOfSession } from './core/session-summary-core.ts';

const BYTES_PER_MB = 1024 * 1024;

interface MachineLinkEndpointOptions {
  listSessions: () => Session[];
  lastWorkedAtOf: (sessionId: string) => number | null;
  savedConfigSettled: () => Promise<unknown>;
  nextSessionWakeAt: () => number | null;
  build: string;
  isRemoteRequest: (request: IncomingMessage) => boolean;
  isDeviceTrusted: (deviceId: string) => boolean;
}

type MachineFacts = Pick<MachineInfo, 'liveSessionCount' | 'nextSessionWakeAt'>;

interface FeedBroadcastOptions {
  listSummaries: () => SessionSummary[];
  machineFacts: () => MachineFacts;
  readMachineInfo: () => Promise<MachineInfo>;
  savedConfigSettled: () => Promise<unknown>;
  isDeviceTrusted: (deviceId: string) => boolean;
}

function sendFrame(feed: WebSocket, frame: MachineFeedFrame): void {
  if (feed.readyState !== WebSocket.OPEN) return;
  if (decideControlSend({ bufferedAmount: feed.bufferedAmount, type: frame.type }).action === 'close') {
    feed.terminate();
    return;
  }
  feed.send(JSON.stringify(frame));
}

function createFeedBroadcast({ listSummaries, machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted }: FeedBroadcastOptions) {
  const deviceIdByFeed = new Map<WebSocket, string>();
  const sentRows = createSentRows();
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
    const { changed, removedIds } = sentRows.takeChanged(listSummaries());
    if (changedInfo === undefined && changed.length === 0 && removedIds.length === 0) return;
    for (const feed of deviceIdByFeed.keys()) sendFrame(feed, { type: 'rows', info: changedInfo, changed, removedIds });
    if (changed.length > 0) await resendOnceWorkTimesAreSaved(changed);
  }

  async function resendOnceWorkTimesAreSaved(sentSummaries: readonly SessionSummary[]): Promise<void> {
    await savedConfigSettled();
    setImmediate(() => { for (const { id } of sentSummaries) noteSessionChanged(id); });
  }

  function noteSessionChanged(sessionId: string): void {
    if (deviceIdByFeed.size === 0) return;
    sentRows.noteChanged(sessionId);
    if (isFlushScheduled) return;
    isFlushScheduled = true;
    setImmediate(() => { flushRows().catch((error: unknown) => console.warn(`[machines] the session feed failed: ${errorMessage(error)}`)); });
  }

  async function join(feed: WebSocket, deviceId: string): Promise<void> {
    feed.once('close', () => { deviceIdByFeed.delete(feed); });
    const machineInfo = await readMachineInfo();
    if (feed.readyState !== WebSocket.OPEN) return;
    if (!isDeviceTrusted(deviceId)) {
      feed.terminate();
      return;
    }
    sentRows.forgetSent();
    sentMachineFacts = '';
    sendFrame(feed, { type: 'summary', info: machineInfo, sessions: listSummaries() });
    deviceIdByFeed.set(feed, deviceId);
  }

  return { join, noteSessionChanged, closeUntrustedFeeds };
}

function createMachineLinkEndpoint({ listSessions, lastWorkedAtOf, savedConfigSettled, nextSessionWakeAt, build, isRemoteRequest, isDeviceTrusted }: MachineLinkEndpointOptions) {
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
    listSummaries: () => listSessions().map((session) => summaryOfSession(session, lastWorkedAtOf(session.id))),
    machineFacts, readMachineInfo, savedConfigSettled, isDeviceTrusted,
  });

  return {
    noteSessionChanged: broadcast.noteSessionChanged,
    closeUntrustedFeeds: broadcast.closeUntrustedFeeds,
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
        broadcast.join(feed, deviceId).catch((error: unknown) => {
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
