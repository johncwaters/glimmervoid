import http from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import net from 'node:net';
import type { Socket } from 'node:net';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';

import { redeemPairing } from '../../server/machines/machine-client.ts';
import type { Session } from '../../session/sessions.ts';
import type { ServerMessageOf } from '../../shared/contracts/control-messages.ts';
import { dashboardClient, openRecordingSocket, waitForMessage } from './dashboard-ws.ts';
import { listenOnLoopback } from './http-server.ts';
import { waitFor } from './wait-for.ts';

const LINK_DEADLINE_MS = 45_000;

interface PageAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

type FramePathReply = ServerMessageOf<'machine-frame-path-result'>;

const NAVIGATION = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
const PAGE_FETCH = { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'null' };

function requestRawPath(port: number, rawPath: string, headers: OutgoingHttpHeaders): Promise<PageAnswer> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: rawPath, headers, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

async function startRecordingRelay(testContext: TestContext, port: number, machinePort: number) {
  const recorded = { toMachine: '', fromMachine: '' };
  const sockets = new Set<Socket>();
  const relay = net.createServer((homeSide) => {
    const machineSide = net.connect(machinePort, '127.0.0.1');
    for (const [socket, otherSocket] of [[homeSide, machineSide], [machineSide, homeSide]]) {
      sockets.add(socket);
      socket.on('error', () => otherSocket.destroy());
      socket.on('close', () => { sockets.delete(socket); otherSocket.destroy(); });
      socket.pipe(otherSocket);
    }
    homeSide.on('data', (chunk) => { recorded.toMachine += chunk.toString('latin1'); });
    machineSide.on('data', (chunk) => { recorded.fromMachine += chunk.toString('latin1'); });
  });
  await listenOnLoopback(relay, port);
  testContext.after(() => {
    relay.close();
    for (const socket of sockets) socket.destroy();
  });
  return recorded;
}

async function openViewer(testContext: TestContext, port: number, cookie: string | null) {
  const headers = cookie === null ? {} : { cookie };
  const { token } = JSON.parse((await requestRawPath(port, '/control-token', headers)).text);
  const origin = `http://127.0.0.1:${port}`;
  const client = { origin, token, url: (route: string) => `ws://127.0.0.1:${port}${route}?token=${encodeURIComponent(token)}`, options: { origin, headers } };
  const { ws, received } = await openRecordingSocket<FramePathReply>(client);
  testContext.after(() => ws.terminate());
  const askForPath = (machineId: string): Promise<FramePathReply> => {
    const requestId = `path-${received.length}`;
    ws.send(JSON.stringify({ type: 'machine-frame-path', requestId, machineId, viewer: 'local', deviceId: 'local' }));
    return waitForMessage({ ws, received }, (frame) => frame.type === 'machine-frame-path-result' && frame.requestId === requestId, 'the frame path reply');
  };
  return { port, headers, received, askForPath, load: (rawPath: string, fetchHeaders: OutgoingHttpHeaders) => requestRawPath(port, rawPath, { ...headers, ...fetchHeaders }) };
}

async function pairPhone(address: string, pairingToken: string): Promise<{ cookie: string; secret: string }> {
  const redeemed = await redeemPairing(address, pairingToken);
  if (!redeemed.ok) throw new Error(redeemed.problem);
  return { cookie: `glimmervoid_device=${redeemed.deviceCookie}`, secret: redeemed.deviceCookie.split('.')[1] };
}

function openForwardedSocket(testContext: TestContext, port: number, rawPath: string, cookie?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${rawPath}`, { origin: 'null', headers: cookie === undefined ? {} : { cookie } });
  const socketState = { isOpened: false, isClosed: false, isRefused: false, received: '' };
  ws.on('open', () => { socketState.isOpened = true; });
  ws.on('message', (raw: Buffer) => { socketState.received += raw.toString('utf8'); });
  ws.on('error', () => { socketState.isRefused = true; });
  ws.on('close', () => { socketState.isClosed = true; });
  testContext.after(() => ws.terminate());
  return socketState;
}

type MachineFrame = ServerMessageOf<'home-repositories'> | ServerMessageOf<'machines-snapshot'> | ServerMessageOf<'machine-changed'> | ServerMessageOf<'machine-removed'>;

async function openDashboard(testContext: TestContext, localPort: number) {
  const { ws, received } = await openRecordingSocket<MachineFrame | ServerMessageOf<'notify'> | ServerMessageOf<'session-secret-request'>>(await dashboardClient(localPort), '/control');
  testContext.after(() => ws.terminate());
  const machineFrames = () => received.filter((frame): frame is MachineFrame => frame.type.startsWith('machine'));
  const alerts = () => received.filter((frame) => frame.type === 'notify');
  const secretCards = () => received.filter((frame) => frame.type === 'session-secret-request');
  const changes = () => machineFrames().filter((frame) => frame.type === 'machine-changed');
  const waitForFrame = (isExpected: (frame: MachineFrame) => boolean, label: string) => waitFor(() => machineFrames().some(isExpected), label, LINK_DEADLINE_MS);
  const waitForHeader = (state: string, reasonCode: string | null) => waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.state === state && (frame.machine.reason?.code ?? null) === reasonCode, `the dashboard shows ${state}`);
  return { received, alerts, secretCards, machineFrames, changes, waitForFrame, waitForHeader };
}

async function runTurn(session: Session, prompt: string, { changes }: Pick<Awaited<ReturnType<typeof openDashboard>>, 'changes'>): Promise<void> {
  for (const [signal, event, state] of [['resume', 'UserPromptSubmit', 'RUNNING'], ['ready', 'Stop', 'COMPLETE']] as const) {
    session._ingestHookSignal({ signal, source: 'hook', ts: Date.now(), event, payload: { prompt } });
    await waitFor(() => changes().at(-1)?.changed[0]?.state === state, `the dashboard shows ${state}`, LINK_DEADLINE_MS);
  }
}

export { LINK_DEADLINE_MS, NAVIGATION, openDashboard, openForwardedSocket, openViewer, PAGE_FETCH, pairPhone, runTurn, startRecordingRelay };
