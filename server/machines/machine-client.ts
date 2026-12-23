import WebSocket from 'ws';

import { MACHINE_FEED_ROUTE, MACHINE_INFO_ROUTE, MachineInfo, MachineVersion, REMOTE_REFUSAL_HEADER, RemoteRefusal } from '../../shared/contracts/machines.ts';
import { DEFAULT_HARD_CEILING } from '../core/control-send-core.ts';
import { COOKIE_NAME, readDeviceCookie } from '../core/cookie.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { cappedResponseText } from '../http-body.ts';
import { missingLinkRefusal, versionRefusalOf } from './core/machine-link-core.ts';

type MachinePage = { ok: true; response: Response; pageText: string } | { ok: false; problem: string };
type RedeemOutcome = { ok: true; deviceCookie: string } | { ok: false; problem: string };
type InfoOutcome =
  | { kind: 'ready' }
  | { kind: 'failed'; problem: string }
  | { kind: 'version-refused'; info: MachineInfo | null; problem: string };

const PROBLEM_BY_REFUSAL: Readonly<Record<RemoteRefusal, string>> = {
  'not-owner': 'only answers its owner\'s Tailscale login, and this machine reached it as someone else. Sign this machine in to Tailscale with the login in remote.ownerLogin there, or clear that setting.',
  'host-not-allowed': 'does not know the address it was reached by. Set remote.publicHost there to the host name in this address, then restart it.',
  'pairing-link-invalid': 'refused the pairing link: it was already used, has expired or is not one of its links. Run glimmervoid pair there for a new one.',
};

function unreachableProblem(machineUrl: string): string {
  return `cannot be reached at ${machineUrl}`;
}

function unexpectedAnswerProblem(machineUrl: string, status: number): string {
  return `did not answer as Glimmervoid does (HTTP ${status}). Check that ${machineUrl} is its remote address and that Glimmervoid runs there.`;
}

function forbiddenProblem(response: Response): string {
  const refusal = RemoteRefusal.safeParse(response.headers.get(REMOTE_REFUSAL_HEADER));
  return refusal.success ? PROBLEM_BY_REFUSAL[refusal.data] : 'refused this machine without a reason this Glimmervoid knows (HTTP 403). Update Glimmervoid on both machines.';
}

async function requestPage(machineUrl: string, route: string, headers: Record<string, string>): Promise<MachinePage> {
  let response: Response | null = null;
  try {
    response = await fetch(new URL(route, machineUrl), {
      headers: { accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(LAUNCH_PROBE_TIMEOUT_MS),
    });
    return { ok: true, response, pageText: await cappedResponseText(response, DEFAULT_HARD_CEILING) };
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
  const page = await requestPage(machineUrl, `/pair/${encodeURIComponent(pairingToken)}`, {});
  if (!page.ok) return page;
  const { response } = page;
  if (response.status === 403) return { ok: false, problem: forbiddenProblem(response) };
  const deviceCookie = deviceCookieFrom(response);
  if (deviceCookie === null) return { ok: false, problem: unexpectedAnswerProblem(machineUrl, response.status) };
  return { ok: true, deviceCookie };
}

function cookieHeaderOf(deviceCookie: string): string {
  return `${COOKIE_NAME}=${deviceCookie}`;
}

async function checkMachineInfo(machineUrl: string, deviceCookie: string, ownBuild: string): Promise<InfoOutcome> {
  const page = await requestPage(machineUrl, MACHINE_INFO_ROUTE, { cookie: cookieHeaderOf(deviceCookie) });
  if (!page.ok) return { kind: 'failed', problem: page.problem };
  const { response, pageText } = page;
  if (response.status === 401) return { kind: 'failed', problem: 'no longer accepts this pairing: it was revoked there or has expired. Remove this machine, run glimmervoid pair there and add it again.' };
  if (response.status === 403) return { kind: 'failed', problem: forbiddenProblem(response) };
  if (!response.ok && response.status !== 404) return { kind: 'failed', problem: unexpectedAnswerProblem(machineUrl, response.status) };
  const presentedInfo = parseJsonOrNull(pageText);
  const version = MachineVersion.safeParse(presentedInfo);
  if (!response.ok || !version.success) return { kind: 'version-refused', info: null, problem: missingLinkRefusal(ownBuild) };
  const versionRefusal = versionRefusalOf(version.data, ownBuild);
  if (versionRefusal !== null) return { kind: 'version-refused', info: MachineInfo.safeParse(presentedInfo).data ?? null, problem: versionRefusal };
  return { kind: 'ready' };
}

function openMachineFeed(machineUrl: string, deviceCookie: string): WebSocket {
  const feedUrl = new URL(MACHINE_FEED_ROUTE, machineUrl);
  feedUrl.protocol = feedUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(feedUrl.href, {
    headers: { cookie: cookieHeaderOf(deviceCookie) },
    maxPayload: DEFAULT_HARD_CEILING,
  });
}

export { checkMachineInfo, openMachineFeed, redeemPairing };
