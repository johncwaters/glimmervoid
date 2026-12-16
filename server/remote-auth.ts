import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import type { Express, NextFunction, Request, Response } from 'express';

import {
  COOKIE_NAME, decideCookieFlags, readDeviceCookie, serializeSetCookie,
} from './core/cookie.ts';
import {
  DEFAULT_DEVICE_MAX_AGE_MS, decideDeviceAuth, deviceNameFromUserAgent, hashSecret,
} from './core/pairing-token.ts';
import { pairUrlOf } from './core/remote-config.ts';
import type { RemoteConfig } from './core/remote-config.ts';
import { classifyRequestOrigin, decideOwnerAccess, decideRequestAccess, isPageNavigation, normalizePathname } from './core/request-trust.ts';
import type { RequestTrust } from './core/request-trust.ts';
import type { PairedDevice, PairingsStore, SeenStore } from './pairings-store.ts';
import type { TailscaleServeWatch } from './tailscale-serve.ts';
import type { DevicePairingAnswer } from '../shared/contracts/watcher-link.ts';
import { escapeMarkup } from '../shared/escape-markup.ts';
import { clock } from '../shared/clock.ts';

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

interface RemoteAuthOptions {
  remote: RemoteConfig;
  remoteListenerPort: () => number | null;
  pairingsStore: PairingsStore;
  seenStore?: SeenStore | null;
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
  devicePairingFor(presentedCookieHeader: string | null): DevicePairingAnswer | null;
  mintPhonePairingLink(): PhonePairingOutcome;
  trustOf(req: IncomingMessage): RequestTrust;
  stop(): Promise<void> | null;
}

function htmlPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeMarkup(title)}</title>
<style>
body { background:#0f0d15; color:#cfcbd9; font:16px/1.5 system-ui, sans-serif; margin:0;
  display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; }
main { max-width:32rem; }
h1 { font-size:20px; line-height:1.2; margin:0 0 .5rem; color:#efedf6; }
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

function createRemoteAuth({
  remote,
  remoteListenerPort,
  pairingsStore,
  seenStore = null,
  tailscaleServeWatch = null,
  now = clock.nowMs,
  onPairingsChanged = () => {},
  log = console.log,
}: RemoteAuthOptions): RemoteAuth {
  const ownerLogin = remote.ownerLogin;
  log(describeOwnerCheck(ownerLogin));
  let isStopped = false;
  const stopWatch = pairingsStore.watch(() => {
    log('[remote] pairings.json changed - device list reloaded');
    onPairingsChanged();
  });

  function authenticate(req: IncomingMessage): AuthOutcome {
    return authenticateCookieHeader(req.headers?.cookie);
  }

  function authenticateCookieHeader(cookieHeader: string | undefined): AuthOutcome {
    const parsed = readDeviceCookie(cookieHeader, COOKIE_NAME);
    if (!parsed) return { ok: false, reason: 'no-cookie', device: null };
    const device = pairingsStore.findDevice(parsed.id);
    if (!device) return { ok: false, reason: 'no-device', device: null };
    const secretMatches = hashesMatch(hashSecret(parsed.secret), device.secretHash);
    const verdict = decideDeviceAuth({ record: device, now: now(), maxAgeMs: DEFAULT_DEVICE_MAX_AGE_MS, secretMatches });
    if (!verdict.ok) return { ok: false, reason: verdict.reason, device: null };
    if (seenStore && !isStopped) seenStore.touch(device.id);
    return { ok: true, reason: null, device };
  }

  function isDeviceTrusted(deviceId: string): boolean {
    return decideDeviceAuth({ record: pairingsStore.findDevice(deviceId), now: now(), maxAgeMs: DEFAULT_DEVICE_MAX_AGE_MS, secretMatches: true }).ok;
  }

  function devicePairingFor(presentedCookieHeader: string | null): DevicePairingAnswer | null {
    if (presentedCookieHeader !== null && authenticateCookieHeader(presentedCookieHeader).ok) return { state: 'paired' };
    const minted = pairingsStore.mintPending({ ttlMs: SIGNED_IN_PAIRING_TTL_MS });
    if (minted === null) return null;
    log('[remote] minted a pairing link for a device signed in through Glimmervoid Cloud');
    return { state: 'minted', path: `/pair/${minted.token}` };
  }

  function mintPhonePairingLink(): PhonePairingOutcome {
    if (!remote.publicHost) return { ok: false, error: NO_PUBLIC_HOST_ERROR };
    const minted = pairingsStore.mintPending({ name: '' });
    if (minted === null) return { ok: false, error: 'Could not write the pairing file, so no link was made.' };
    log('[remote] minted a pairing link from Settings');
    return { ok: true, url: pairUrlOf(remote, minted.token) };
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
    const authenticated = trust === 'remote' && ownerOk ? authenticate(req).ok : false;

    const decision = decideRequestAccess({
      trust,
      pathname: normalizePathname(req.url).pathname,
      authenticated,
      ownerOk,
      canAutoPair: ownerLogin !== '' && isPageNavigation(req.method, req.headers.accept) && tailscaleServeWatch?.isTrusted() === true,
    });
    if (decision.allow) {
      next();
      return;
    }
    if (decision.action === 'auto-pair' && tailscaleServeWatch) {
      tailscaleServeWatch.confirmTrusted()
        .then((isStillTrusted) => {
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
          res.redirect(303, `/pair/${minted.token}`);
        })
        .catch(next);
      return;
    }
    if (decision.action === 'not-owner') {
      res.status(403)
        .type('html')
        .send(htmlPage('Not the owner', 'This Glimmervoid only answers its owner\'s Tailscale login.'));
      return;
    }
    rejectUnpaired(res);
  }

  function isUpgradeAuthorized(req: IncomingMessage): boolean {
    if (!isOwner(req)) return false;
    return authenticate(req).ok;
  }

  function mountPairRoutes(app: Express): void {
    app.get('/pair/:token', (req: Request, res: Response) => {
      const outcome = pairingsStore.redeem(req.params.token, {
        fallbackName: deviceNameFromUserAgent(req.headers['user-agent']),
      });
      if (!outcome.ok) {
        log(`[remote] pairing rejected (${outcome.reason})`);
        res.status(403)
          .type('html')
          .send(htmlPage('Pairing link not valid', 'This link was already used, has expired, or is not recognized. Run "glimmervoid pair" on the host machine for a fresh one.'));
        return;
      }
      if (!outcome.device) {
        res.status(403).type('html').send(htmlPage('Pairing link not valid', 'This link was already used, has expired, or is not recognized. Run "glimmervoid pair" on the host machine for a fresh one.'));
        return;
      }
      const flags = decideCookieFlags({ forwardedProto: req.headers['x-forwarded-proto'] });
      log(`[remote] paired device ${outcome.device.id} (${outcome.device.name})`);
      res.setHeader('Set-Cookie', serializeSetCookie(COOKIE_NAME, outcome.cookieValue, {
        maxAgeSeconds: DEVICE_COOKIE_MAX_AGE_SECONDS,
        secure: flags.secure,
        sameSite: flags.sameSite,
        httpOnly: true,
        path: '/',
      }));
      res.redirect(303, '/');
    });
  }

  function stop(): Promise<void> | null {
    isStopped = true;
    stopWatch();
    tailscaleServeWatch?.stop();
    return seenStore?.pending ?? null;
  }

  return { httpMiddleware, isUpgradeAuthorized, mountPairRoutes, authenticate, isDeviceTrusted, devicePairingFor, mintPhonePairingLink, trustOf, stop };
}

export { createRemoteAuth };
export type { PhonePairingOutcome };
