import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Express, NextFunction, Request, Response } from 'express';

import {
  COOKIE_NAME, decideCookieFlags, readDeviceCookie, serializeSetCookie,
} from './core/cookie.ts';
import {
  DEFAULT_DEVICE_MAX_AGE_MS, decideDeviceAuth, deviceNameFromUserAgent, hashSecret, isIdleDevice,
} from './core/pairing-token.ts';
import type { LinkBackGrants, MintedPairingLink } from './machines/link-back.ts';
import { pairUrlOf, remotePublicOriginOf } from './core/remote-config.ts';
import type { RemoteConfig } from './core/remote-config.ts';
import { PAIR_PATH_PREFIX, classifyRequestOrigin, decideOwnerAccess, decideRequestAccess, isPageNavigation, normalizePathname } from './core/request-trust.ts';
import type { RequestTrust } from './core/request-trust.ts';
import { createOpenDeviceRequests } from './open-device-requests.ts';
import type { PairedDevice, PairingsStore, SeenStore } from './pairings-store.ts';
import type { TailscaleServeWatch } from './tailscale-serve.ts';
import { REMOTE_REFUSAL_HEADER } from '../shared/contracts/machines.ts';
import type { RemoteRefusal } from '../shared/contracts/machines.ts';
import { escapeMarkup } from '../shared/escape-markup.ts';
import { clock } from '../shared/clock.ts';
import { errorLabel } from '../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../shared/timer-deps.ts';

const ACTIVITY_SWEEP_MS = 60 * 60 * 1000;
const DEVICE_COOKIE_MAX_AGE_SECONDS = Math.floor(DEFAULT_DEVICE_MAX_AGE_MS / 1000);
const TAILSCALE_USER_LOGIN_HEADER = 'tailscale-user-login';
const SIGNED_IN_PAIRING_TTL_MS = 2 * 60 * 1000;

interface AuthOutcome {
  ok: boolean;
  reason: string | null;
  device: PairedDevice | null;
}

type PhonePairingOutcome = { ok: true; url: string } | { ok: false; error: string };

const NO_PUBLIC_HOST_ERROR = 'A phone reaches this computer through an HTTPS proxy such as Tailscale. Set remote.publicHost in config.json, then restart.';
const NO_MACHINE_HOST_ERROR = 'remote.publicHost is not set in config.json here, so other machines cannot reach this one';

interface RemoteAuthOptions {
  remote: RemoteConfig;
  remoteListenerPort: () => number | null;
  pairingsStore: PairingsStore;
  seenStore: SeenStore;
  tailscaleServeWatch?: TailscaleServeWatch | null;
  now?: () => number;
  onPairingsChanged?: () => void;
  log?: (message: string) => void;
}

interface RemoteAuth {
  httpMiddleware(req: Request, res: Response, next: NextFunction): void;
  isUpgradeAuthorized(req: IncomingMessage): boolean;
  mountPairRoutes(app: Express): void;
  authenticate(req: IncomingMessage): AuthOutcome;
  isDeviceTrusted(deviceId: string): boolean;
  closeUntrustedRequests(): void;
  trackDeviceRequest(request: IncomingMessage, response: ServerResponse, deviceId: string): void;
  isOwner(req: IncomingMessage): boolean;
  mintPhonePairingLink(): Promise<PhonePairingOutcome>;
  linkBackGrants: Omit<LinkBackGrants, 'ownName'>;
  trustOf(req: IncomingMessage): RequestTrust;
  stop(): Promise<void> | null;
}

function sendRefusal(response: Response, refusal: RemoteRefusal, contentType: string, body: string): void {
  response.status(403).setHeader(REMOTE_REFUSAL_HEADER, refusal);
  response.type(contentType).send(body);
}

function htmlPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeMarkup(title)}</title>
<style>
body { background:#0f0d15; color:#cfcbd9; font:14px/1.5 'CommitMono', 'Cascadia Code', 'Fira Code', 'Consolas', 'Menlo', monospace; margin:0;
  display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; box-sizing:border-box; }
main { max-width:32rem; }
h1 { font-size:16px; line-height:1.3; margin:0 0 8px; color:#efedf6; }
p { margin:0; color:#b0aabf; }
</style></head>
<body><main><h1>${escapeMarkup(title)}</h1><p>${escapeMarkup(message)}</p></main></body></html>`;
}

function hashesMatch(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function describeOwnerCheck(ownerLogin: string): string {
  if (ownerLogin === '') return '[remote] owner check off: set remote.ownerLogin to answer only your Tailscale login';
  return `[remote] owner check on: only Tailscale login ${ownerLogin} is answered`;
}

function rejectUnpaired(response: Response): void {
  response.status(401)
    .type('html')
    .send(htmlPage('Pairing required', 'This device is not paired with Glimmervoid. Run "glimmervoid pair" on the host machine and open the link it prints.'));
}

async function redeemLink(pairingsStore: PairingsStore, request: Request, response: Response, log: (message: string) => void): Promise<void> {
  const outcome = await pairingsStore.redeem(request.params.token, {
    fallbackName: deviceNameFromUserAgent(request.headers['user-agent']),
  });
  if (!outcome.ok || !outcome.device) {
    log(`[remote] pairing rejected (${outcome.reason})`);
    sendRefusal(response, 'pairing-link-invalid', 'html', htmlPage('Pairing link not valid', 'This link was already used, has expired, or is not recognized. Run "glimmervoid pair" on the host machine for a fresh one.'));
    return;
  }
  const flags = decideCookieFlags({ forwardedProto: request.headers['x-forwarded-proto'] });
  log(`[remote] paired device ${outcome.device.id} (${outcome.device.name})`);
  response.setHeader('Set-Cookie', serializeSetCookie(COOKIE_NAME, outcome.cookieValue, {
    maxAgeSeconds: DEVICE_COOKIE_MAX_AGE_SECONDS,
    secure: flags.secure,
    sameSite: flags.sameSite,
    httpOnly: true,
    path: '/',
  }));
  response.redirect(303, '/');
}

function trackPairingActivity({ pairingsStore, seenStore, now, log }: Required<Pick<RemoteAuthOptions, 'pairingsStore' | 'seenStore' | 'now' | 'log'>>) {
  seenStore.retryStartupRead();
  let isStopped = false;
  function noteActivity(id: string): void {
    if (isStopped) return;
    const device = pairingsStore.findDevice(id);
    if (device && decideDeviceAuth({ record: device, now: now(), secretMatches: true }).ok) seenStore.touch(id);
  }
  const openDeviceRequests = createOpenDeviceRequests(noteActivity);
  let cleanup: Promise<void> | null = null;
  function sweep(): void {
    if (cleanup) return;
    for (const id of openDeviceRequests.connectedDevices()) noteActivity(id);
    cleanup = pairingsStore.pruneIdle(seenStore)
      .catch((error: unknown) => log(`[remote] idle pairing cleanup failed: ${errorLabel(error)}`))
      .finally(() => { cleanup = null; });
  }
  sweep();
  const timer = unrefTimer(DEFAULT_TIMER_FNS.setIntervalFn(sweep, ACTIVITY_SWEEP_MS));

  async function stop(): Promise<void> {
    DEFAULT_TIMER_FNS.clearIntervalFn(timer);
    for (const id of openDeviceRequests.connectedDevices()) noteActivity(id);
    isStopped = true;
    await cleanup;
    await seenStore.flush();
  }

  return { openDeviceRequests, stop, get pending() { return cleanup; }, get isStopped() { return isStopped; } };
}

function createPairingLinks({ remote, remoteListenerPort, pairingsStore, pendingCleanup, log }: Pick<RemoteAuthOptions, 'remote' | 'remoteListenerPort' | 'pairingsStore'> & { pendingCleanup: () => Promise<void> | null; log: (message: string) => void }) {
  async function mintPairingLink(name: string, linkOf: (token: string) => string): Promise<MintedPairingLink> {
    await pendingCleanup();
    const minted = pairingsStore.mintPending({ name });
    if (minted === null) return { ok: false, error: 'Could not write the pairing file, so no link was made.' };
    return { ok: true, url: linkOf(minted.token), deviceId: minted.deviceId };
  }

  async function mintPhonePairingLink(): Promise<PhonePairingOutcome> {
    if (!remote.publicHost) return { ok: false, error: NO_PUBLIC_HOST_ERROR };
    log('[remote] minting a pairing link from Settings');
    const minted = await mintPairingLink('', (token) => pairUrlOf(remote, token));
    return minted.ok ? { ok: true, url: minted.url } : minted;
  }

  async function mintMachinePairingLink(machineName: string): Promise<MintedPairingLink> {
    const origin = remotePublicOriginOf(remote, remoteListenerPort());
    if (origin === null) return { ok: false, error: NO_MACHINE_HOST_ERROR };
    log(`[remote] minting a pairing link so ${machineName} can link back`);
    return mintPairingLink(machineName, (token) => `${origin}${PAIR_PATH_PREFIX}${token}`);
  }

  return { mintPhonePairingLink, mintMachinePairingLink };
}

function createRemoteAuth({
  remote,
  remoteListenerPort,
  pairingsStore,
  seenStore,
  tailscaleServeWatch = null,
  now = clock.nowMs,
  onPairingsChanged = () => {},
  log = console.log,
}: RemoteAuthOptions): RemoteAuth {
  const ownerLogin = remote.ownerLogin;
  log(describeOwnerCheck(ownerLogin));
  const activity = trackPairingActivity({ pairingsStore, seenStore, now, log });
  const { openDeviceRequests } = activity;
  const { mintPhonePairingLink, mintMachinePairingLink } = createPairingLinks({ remote, remoteListenerPort, pairingsStore, pendingCleanup: () => activity.pending, log });
  const stopWatch = pairingsStore.watch(() => {
    log('[remote] pairings.json changed - device list reloaded');
    onPairingsChanged();
  });

  function activeDevice(id: string): PairedDevice | null {
    const device = pairingsStore.findDevice(id);
    if (!device || !Number.isFinite(device.createdAt) || isIdleDevice(device.createdAt, seenStore.lastSeen(id), now())) return null;
    return device;
  }

  function authenticate(req: IncomingMessage): AuthOutcome {
    const parsed = readDeviceCookie(req.headers?.cookie, COOKIE_NAME);
    if (!parsed) return { ok: false, reason: 'no-cookie', device: null };
    const device = activeDevice(parsed.id);
    if (!device) return { ok: false, reason: 'no-device', device: null };
    const secretMatches = hashesMatch(hashSecret(parsed.secret), device.secretHash);
    const verdict = decideDeviceAuth({ record: device, now: now(), maxAgeMs: DEFAULT_DEVICE_MAX_AGE_MS, secretMatches });
    if (!verdict.ok) return { ok: false, reason: verdict.reason, device: null };
    if (!activity.isStopped) seenStore.touch(device.id);
    return { ok: true, reason: null, device };
  }

  function isDeviceTrusted(deviceId: string): boolean {
    return decideDeviceAuth({ record: activeDevice(deviceId), now: now(), maxAgeMs: DEFAULT_DEVICE_MAX_AGE_MS, secretMatches: true }).ok;
  }

  function isOwner(req: IncomingMessage): boolean {
    return decideOwnerAccess({
      ownerLogin,
      presentedLogin: req.headers?.[TAILSCALE_USER_LOGIN_HEADER],
    });
  }

  function trustOf(req: IncomingMessage): RequestTrust {
    return classifyRequestOrigin({
      localPort: req.socket ? req.socket.localPort : null,
      remoteListenerPort: remoteListenerPort(),
    });
  }

  function httpMiddleware(req: Request, res: Response, next: NextFunction): void {
    const trust = trustOf(req);

    const ownerOk = trust === 'remote' ? isOwner(req) : false;
    const device = trust === 'remote' && ownerOk ? authenticate(req).device : null;

    const decision = decideRequestAccess({
      trust,
      pathname: normalizePathname(req.url).pathname,
      authenticated: device !== null,
      ownerOk,
      canAutoPair: ownerLogin !== '' && isPageNavigation(req.method, req.headers.accept) && tailscaleServeWatch?.isTrusted() === true,
    });
    if (decision.allow) {
      if (device !== null) openDeviceRequests.track(req.socket, res, device.id);
      next();
      return;
    }
    if (decision.action === 'auto-pair' && tailscaleServeWatch) {
      tailscaleServeWatch.confirmTrusted()
        .then(async (isStillTrusted) => {
          await activity.pending;
          if (!isStillTrusted) {
            rejectUnpaired(res);
            return;
          }
          const minted = pairingsStore.mintPending({ ttlMs: SIGNED_IN_PAIRING_TTL_MS });
          if (minted === null) {
            rejectUnpaired(res);
            return;
          }
          log(`[remote] minted a pairing link for Tailscale login ${ownerLogin}`);
          res.redirect(303, `${PAIR_PATH_PREFIX}${minted.token}`);
        })
        .catch(next);
      return;
    }
    if (decision.action === 'not-owner') {
      sendRefusal(res, 'not-owner', 'html', htmlPage('Not the owner', 'This Glimmervoid only answers its owner\'s Tailscale login.'));
      return;
    }
    rejectUnpaired(res);
  }

  function isUpgradeAuthorized(req: IncomingMessage): boolean {
    if (!isOwner(req)) return false;
    const { device } = authenticate(req);
    if (!device) return false;
    openDeviceRequests.trackUpgrade(req.socket, device.id);
    return true;
  }

  function mountPairRoutes(app: Express): void {
    app.get(`${PAIR_PATH_PREFIX}:token`, (request, response, next) => {
      redeemLink(pairingsStore, request, response, log).catch(next);
    });
  }

  function stop(): Promise<void> {
    stopWatch();
    tailscaleServeWatch?.stop();
    return activity.stop();
  }

  return { httpMiddleware, isUpgradeAuthorized, mountPairRoutes, authenticate, isDeviceTrusted, closeUntrustedRequests: () => openDeviceRequests.closeUntrusted(isDeviceTrusted), trackDeviceRequest: (request, response, deviceId) => openDeviceRequests.track(request.socket, response, deviceId), isOwner, mintPhonePairingLink, linkBackGrants: { mintPairingLink: mintMachinePairingLink, deviceIds: () => pairingsStore.listDevices().map(({ id }) => id), isDeviceTrusted, revokeDevice: pairingsStore.revokeDevice }, trustOf, stop };
}

export { createRemoteAuth, sendRefusal };
export type { PhonePairingOutcome, RemoteAuth };
