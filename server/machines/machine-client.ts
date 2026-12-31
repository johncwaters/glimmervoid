import fs from 'node:fs';
import { Readable } from 'node:stream';
import WebSocket from 'ws';
import type { z } from 'zod';

import { LINKED_HOME_HEADER, LINKED_HOME_PROTOCOL_HEADER, MACHINE_FEED_ROUTE, MACHINE_FRAME_MAX_BYTES, MACHINE_FRAME_MAX_FRAGMENTS, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION, MachineInfo, MachineVersion, REMOTE_REFUSAL_HEADER, RemoteRefusal } from '../../shared/contracts/machines.ts';
import { TRANSFER_CHUNK_BYTES } from '../../shared/contracts/transfer-messages.ts';
import type { MachineReasonCode } from '../../shared/contracts/machines.ts';
import { COOKIE_NAME, readDeviceCookie } from '../core/cookie.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { PAIR_PATH_PREFIX } from '../core/request-trust.ts';
import { cappedResponseText } from '../http-body.ts';
import { missingLinkRefusal, versionRefusalOf } from './core/machine-link-core.ts';
import type { MachineRefusal } from './core/machine-link-core.ts';

type MachinePage = { ok: true; response: Response; pageText: string } | { ok: false; problem: string };
type RedeemOutcome = { ok: true; deviceCookie: string } | { ok: false; problem: string };
type MachineAnswer<Reply> = { kind: 'answered'; status: number; reply: Reply } | { kind: 'unanswered' };
type InfoOutcome =
  | { kind: 'ready'; info: MachineInfo | null; version: MachineVersion }
  | { kind: 'failed'; problem: string; reasonCode: MachineReasonCode | null }
  | ({ kind: 'version-refused'; info: MachineInfo | null } & MachineRefusal);


const REFUSAL_BY_HEADER: Readonly<Record<RemoteRefusal, MachineRefusal>> = {
  'not-owner': { reasonCode: 'not-owner', problem: 'only answers its owner\'s Tailscale login, and this machine reached it as someone else. Sign this machine in to Tailscale with the login in remote.ownerLogin there, or clear that setting.' },
  'host-not-allowed': { reasonCode: 'host-not-allowed', problem: 'does not know the address it was reached by. Set remote.publicHost there to the host name in this address, then restart it.' },
  'pairing-link-invalid': { reasonCode: 'pairing-lost', problem: 'refused the pairing link: it was already used, has expired or is not one of its links. Run glimmervoid pair there for a new one.' },
};

function unreachableProblem(machineUrl: string): string {
  return `cannot be reached at ${machineUrl}`;
}

function unexpectedAnswerProblem(machineUrl: string, status: number): string {
  return `did not answer as Glimmervoid does (HTTP ${status}). Check that ${machineUrl} is its remote address and that Glimmervoid runs there.`;
}

function forbiddenRefusal(response: Response): MachineRefusal {
  const refusal = RemoteRefusal.safeParse(response.headers.get(REMOTE_REFUSAL_HEADER));
  return refusal.success ? REFUSAL_BY_HEADER[refusal.data] : { reasonCode: 'not-understood', problem: 'refused this machine without a reason this Glimmervoid knows (HTTP 403). Update Glimmervoid on both machines.' };
}

async function requestPage(machineUrl: string, route: string, headers: Record<string, string>, { timeoutMs = LAUNCH_PROBE_TIMEOUT_MS, ...postedBody }: { timeoutMs?: number; method?: 'POST'; body?: string } = {}): Promise<MachinePage> {
  let response: Response | null = null;
  try {
    response = await fetch(new URL(route, machineUrl), {
      ...postedBody,
      headers: { accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: true, response, pageText: await cappedResponseText(response, MACHINE_FRAME_MAX_BYTES) };
  } catch {
    return { ok: false, problem: response === null ? unreachableProblem(machineUrl) : unexpectedAnswerProblem(machineUrl, response.status) };
  }
}

function deviceCookieFrom(response: Response): string | null {
  for (const setCookie of response.headers.getSetCookie()) {
    const device = readDeviceCookie(setCookie.split(';')[0]);
    if (device !== null) return `${device.id}.${device.secret}`;
  }
  return null;
}

async function redeemPairing(machineUrl: string, pairingToken: string): Promise<RedeemOutcome> {
  const page = await requestPage(machineUrl, `${PAIR_PATH_PREFIX}${encodeURIComponent(pairingToken)}`, {});
  if (!page.ok) return page;
  const { response } = page;
  if (response.status === 403) return { ok: false, problem: forbiddenRefusal(response).problem };
  const deviceCookie = deviceCookieFrom(response);
  if (deviceCookie === null) return { ok: false, problem: unexpectedAnswerProblem(machineUrl, response.status) };
  return { ok: true, deviceCookie };
}

function cookieHeaderOf(deviceCookie: string): string {
  return `${COOKIE_NAME}=${deviceCookie}`;
}

async function isMachineAnswering(machineUrl: string, deviceCookie: string): Promise<boolean> {
  const page = await requestPage(machineUrl, MACHINE_INFO_ROUTE, { cookie: cookieHeaderOf(deviceCookie) });
  return page.ok && page.response.ok;
}

async function checkMachineInfo(machineUrl: string, deviceCookie: string, ownBuild: string): Promise<InfoOutcome> {
  const page = await requestPage(machineUrl, MACHINE_INFO_ROUTE, { cookie: cookieHeaderOf(deviceCookie) });
  if (!page.ok) return { kind: 'failed', problem: page.problem, reasonCode: null };
  const { response, pageText } = page;
  if (response.status === 401) return { kind: 'failed', reasonCode: 'pairing-lost', problem: 'no longer accepts this pairing: it was revoked there or has expired. Remove this machine, run glimmervoid pair there and add it again.' };
  if (response.status === 403) return { kind: 'failed', ...forbiddenRefusal(response) };
  if (!response.ok && response.status !== 404) return { kind: 'failed', problem: unexpectedAnswerProblem(machineUrl, response.status), reasonCode: null };
  const presentedInfo = parseJsonOrNull(pageText);
  const version = MachineVersion.safeParse(presentedInfo);
  if (!response.ok || !version.success) return { kind: 'version-refused', info: null, ...missingLinkRefusal(ownBuild) };
  const versionRefusal = versionRefusalOf(version.data, ownBuild);
  if (versionRefusal !== null) return { kind: 'version-refused', info: MachineInfo.safeParse(presentedInfo).data ?? null, ...versionRefusal };
  return { kind: 'ready', info: MachineInfo.safeParse(presentedInfo).data ?? null, version: version.data };
}

async function askMachine<Reply>({ machineUrl, deviceCookie, homeId, route, body, timeoutMs, replySchema }: { machineUrl: string; deviceCookie: string; homeId: string; route: string; body: object; timeoutMs: number; replySchema: z.ZodType<Reply> }): Promise<MachineAnswer<Reply>> {
  const headers = { cookie: cookieHeaderOf(deviceCookie), 'content-type': 'application/json', [LINKED_HOME_HEADER]: homeId, [LINKED_HOME_PROTOCOL_HEADER]: String(MACHINE_LINK_PROTOCOL_VERSION) };
  const page = await requestPage(machineUrl, route, headers, { method: 'POST', body: JSON.stringify(body), timeoutMs });
  if (!page.ok) return { kind: 'unanswered' };
  const reply = replySchema.safeParse(parseJsonOrNull(page.pageText));
  return reply.success ? { kind: 'answered', status: page.response.status, reply: reply.data } : { kind: 'unanswered' };
}

async function uploadMachineFile<Reply>({ machineUrl, deviceCookie, homeId, route, filePath, sizeBytes, timeoutMs, replySchema }: {
  machineUrl: string;
  deviceCookie: string;
  homeId: string;
  route: string;
  filePath: string;
  sizeBytes: number;
  timeoutMs: number;
  replySchema: z.ZodType<Reply>;
}): Promise<MachineAnswer<Reply>> {
  const fileStream = fs.createReadStream(filePath, { highWaterMark: TRANSFER_CHUNK_BYTES });
  const webBody = Readable.toWeb(fileStream) as BodyInit;
  try {
    const response = await fetch(new URL(route, machineUrl), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        cookie: cookieHeaderOf(deviceCookie),
        'content-type': 'application/octet-stream',
        'content-length': String(sizeBytes),
        [LINKED_HOME_HEADER]: homeId,
        [LINKED_HOME_PROTOCOL_HEADER]: String(MACHINE_LINK_PROTOCOL_VERSION),
      },
      body: webBody,
      duplex: 'half',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
    const pageText = await cappedResponseText(response, MACHINE_FRAME_MAX_BYTES);
    const reply = replySchema.safeParse(parseJsonOrNull(pageText));
    return reply.success ? { kind: 'answered', status: response.status, reply: reply.data } : { kind: 'unanswered' };
  } catch {
    return { kind: 'unanswered' };
  } finally {
    fileStream.destroy();
  }
}

function openMachineFeed(machineUrl: string, deviceCookie: string, homeId: string): WebSocket {
  const feedUrl = new URL(MACHINE_FEED_ROUTE, machineUrl);
  feedUrl.protocol = feedUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(feedUrl.href, {
    headers: { cookie: cookieHeaderOf(deviceCookie), [LINKED_HOME_HEADER]: homeId, [LINKED_HOME_PROTOCOL_HEADER]: String(MACHINE_LINK_PROTOCOL_VERSION) },
    maxPayload: MACHINE_FRAME_MAX_BYTES,
    maxFragments: MACHINE_FRAME_MAX_FRAGMENTS,
  });
}

export { askMachine, checkMachineInfo, isMachineAnswering, cookieHeaderOf, openMachineFeed, redeemPairing, uploadMachineFile };
export type { MachineAnswer };
