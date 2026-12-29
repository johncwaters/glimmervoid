import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { createServer, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';

import {
  createPairingsStore, createSeenStore, pairingsSignature,
} from '../server/pairings-store.ts';
import type { PairedDevice, PairingsStore } from '../server/pairings-store.ts';
import { hashSecret } from '../server/core/pairing-token.ts';
import { createRemoteAuth } from '../server/remote-auth.ts';
import { normalizeRemoteConfig } from '../server/core/remote-config.ts';
import { COOKIE_NAME } from '../server/core/cookie.ts';
import { clock } from '../shared/clock.ts';

interface StoreScope {
  store: PairingsStore;
  filePath: string;
  dir: string;
  warnings: string[];
}

function mintedToken(store: PairingsStore, name?: string): { token: string; expiresAt: number } {
  const minted = store.mintPending(name === undefined ? {} : { name });
  if (!minted) throw new Error('the mint was refused');
  return minted;
}

async function redeemedDevice(store: PairingsStore, token: string, options?: { fallbackName?: string }): Promise<PairedDevice> {
  const outcome = await store.redeem(token, options);
  if (!outcome.device) throw new Error(`the redemption was refused: ${outcome.reason}`);
  return outcome.device;
}

function device(store: PairingsStore, id: string): PairedDevice {
  const found = store.findDevice(id);
  if (!found) throw new Error(`no device ${id}`);
  return found;
}

function readDoc(filePath: string): { version?: unknown; pending: Record<string, unknown>[]; devices: Record<string, unknown>[] } {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('the pairings file is not a JSON object');
  const { version, pending, devices } = parsed as { version?: unknown; pending?: unknown; devices?: unknown };
  if (!Array.isArray(pending) || !Array.isArray(devices)) throw new Error('the pairings file carries no arrays');
  return { version, pending, devices };
}

async function withTempStore(run: (scope: StoreScope) => void | Promise<void>, { clock }: { clock?: () => number } = {}): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-'));
  const filePath = path.join(dir, 'pairings.json');
  const warnings: string[] = [];
  try {
    const store = createPairingsStore({
      filePath,
      now: clock || Date.now,
      warn: (message) => warnings.push(message),
    });
    await run({ store, filePath, dir, warnings });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('mint writes an atomic file holding only the token HASH', () => {
  return withTempStore(({ store, filePath }) => {
    const minted = mintedToken(store, 'phone');
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes(minted.token), false, 'the plaintext token is never persisted');
    const doc = readDoc(filePath);
    assert.equal(doc.version, 1);
    assert.equal(doc.pending.length, 1);
    assert.equal(doc.pending[0]?.tokenHash, hashSecret(minted.token));
    assert.equal(doc.pending[0]?.name, 'phone');
    assert.equal(doc.pending[0]?.usedAt, null);
  });
});

test('redeem mints a device, marks the token used, and is single use', () => {
  return withTempStore(async ({ store, filePath }) => {
    const minted = mintedToken(store, 'phone');
    const first = await store.redeem(minted.token);
    assert.equal(first.ok, true);
    assert.ok(first.device, 'a device was minted');
    assert.equal(first.device.name, 'phone');
    const cookieValue = first.cookieValue;
    assert.ok(cookieValue, 'a cookie value was issued');
    assert.equal(cookieValue.startsWith(`${first.device.id}.`), true);

    const doc = readDoc(filePath);
    assert.equal(typeof doc.pending[0]?.usedAt, 'number');
    assert.equal(doc.devices.length, 1);
    assert.equal(String(doc.devices[0]?.secretHash).length, 64);
    assert.equal(fs.readFileSync(filePath, 'utf8').includes(cookieValue), false, 'the cookie value is never persisted');

    const replay = await store.redeem(minted.token);
    assert.deepEqual({ ok: replay.ok, reason: replay.reason }, { ok: false, reason: 'used' });
    assert.equal(readDoc(filePath).devices.length, 1, 'no second device from a replay');
  });
});

test('an expired token is rejected', () => {
  let clockValue = 1000;
  return withTempStore(async ({ store }) => {
    const minted = mintedToken(store, 'phone');
    clockValue = minted.expiresAt + 1;
    const outcome = await store.redeem(minted.token);
    assert.deepEqual({ ok: outcome.ok, reason: outcome.reason }, { ok: false, reason: 'expired' });
  }, { clock: () => clockValue });
});

test('a corrupt file fails CLOSED: no devices, and writes are refused rather than clobbering it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-bad-'));
  const filePath = path.join(dir, 'pairings.json');
  fs.writeFileSync(filePath, '{ this is not json', 'utf8');
  const warnings: string[] = [];
  try {
    const store = createPairingsStore({ filePath, warn: (message) => warnings.push(message) });
    assert.deepEqual(store.listDevices(), [], 'no devices means every remote request is refused');
    assert.equal(store.findDevice('anything'), null);
    assert.equal(store.mintPending({ name: 'x' }), null);
    assert.deepEqual(store.revokeDevice('x'), { ok: false, reason: 'write-failed' });
    assert.equal(fs.readFileSync(filePath, 'utf8'), '{ this is not json', 'the unreadable file is left intact');
    assert.equal(warnings.length > 0, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pairings file a newer version wrote is never written away: another version fails closed and stays as is, and version 1 keeps what it cannot read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-newer-'));
  const filePath = path.join(dir, 'pairings.json');
  const warnings: string[] = [];
  try {
    const newerText = JSON.stringify({ version: 2, pending: [], devices: [{ id: 'zq-device', secretHash: 'zq-hash', revokedAt: null }], laterKey: 'zq' });
    fs.writeFileSync(filePath, newerText, 'utf8');
    const newerStore = createPairingsStore({ filePath, warn: (message) => warnings.push(message) });
    assert.deepEqual(newerStore.listDevices(), [], 'a device another version wrote is trusted for nothing');
    assert.equal(newerStore.mintPending({ name: 'x' }), null);
    assert.deepEqual(newerStore.revokeDevice('zq-device'), { ok: false, reason: 'write-failed' });
    assert.equal(fs.readFileSync(filePath, 'utf8'), newerText, 'the other version file is left as it was');
    assert.equal(warnings.some((warning) => warning.includes('version 2')), true, 'the warning names the version that wrote it');

    const unreadPending = { laterTokenShape: 'zq' };
    const unreadDevice = { laterIdShape: 'zq' };
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, pending: [unreadPending], devices: [unreadDevice, { id: 'zq-kept', secretHash: 'zq-hash', name: 'kept', createdAt: 1, revokedAt: null }], laterKey: 'zq' }), 'utf8');
    const store = createPairingsStore({ filePath, warn: (message) => warnings.push(message) });
    assert.deepEqual(store.listDevices().map((pairedDevice) => pairedDevice.id), ['zq-kept']);
    mintedToken(store, 'phone');
    assert.deepEqual(store.revokeDevice('zq-kept'), { ok: true, reason: null });
    const written: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal((written as { laterKey?: unknown }).laterKey, 'zq', 'an unknown top-level key survives');
    const { pending, devices } = readDoc(filePath);
    assert.deepEqual(pending[0], unreadPending, 'a pending entry this version cannot read survives');
    assert.deepEqual(devices[0], unreadDevice, 'a device this version cannot read survives');
    assert.equal(devices.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('save re-reads before writing, so a concurrent revocation is not clobbered by a stale snapshot', () => {
  return withTempStore(async ({ store, filePath }) => {
    const paired = await redeemedDevice(store, mintedToken(store, 'phone').token);

    const onDisk = readDoc(filePath);
    const stored = onDisk.devices[0];
    assert.ok(stored, 'the redeemed device was persisted');
    stored.revokedAt = 12345;
    fs.writeFileSync(filePath, JSON.stringify(onDisk, null, 2), 'utf8');

    assert.equal(typeof mintedToken(store, 'laptop').token, 'string');
    const after = readDoc(filePath);
    assert.equal(after.devices.find((row) => row.id === paired.id)?.revokedAt, 12345, 'the external revocation survived');
  });
});

test('watch installs no reload interval while the file watch works', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-timers-'));
  const filePath = path.join(dir, 'pairings.json');
  let installedIntervals = 0;
  const setIntervalFn = (callback: () => void, ms: number): NodeJS.Timeout => {
    installedIntervals += 1;
    return setInterval(callback, ms);
  };
  try {
    const reader = createPairingsStore({ filePath, setIntervalFn });
    const stop = reader.watch(() => {});
    stop();
    assert.equal(installedIntervals, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pairingsSignature ignores formatting and key order, tracks auth-relevant fields', () => {
  const paired = { id: 'd1', name: 'phone', createdAt: 1, secretHash: 'h', revokedAt: null };
  const base = { version: 1, pending: [], devices: [paired] };
  const reserialized = JSON.parse(JSON.stringify(base));
  assert.equal(pairingsSignature(base), pairingsSignature(reserialized), 'identical content, one signature');
  assert.notEqual(
    pairingsSignature(base),
    pairingsSignature({ ...base, devices: [{ ...paired, revokedAt: 5 }] }),
    'a revocation must change the signature',
  );
  assert.notEqual(
    pairingsSignature(base),
    pairingsSignature({ version: 1, pending: [{ tokenHash: 't' }], devices: base.devices }),
    'a new pending token must change the signature',
  );
  assert.equal(pairingsSignature(null), pairingsSignature(undefined), 'garbage coerces to the empty doc');
});

test('an unchanged reload refreshes the snapshot but does NOT report a change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-quiet-'));
  const filePath = path.join(dir, 'pairings.json');
  try {
    const writer = createPairingsStore({ filePath });
    const paired = await redeemedDevice(writer, mintedToken(writer, 'phone').token);

    const reader = createPairingsStore({ filePath });
    let changes = 0;
    const stop = reader.watch(() => { changes += 1; });
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      fs.writeFileSync(filePath, raw, 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(changes, 0, 'no change reported for identical content');

      writer.revokeDevice(paired.id);
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(changes, 1, 'a real revocation still reports exactly once');
      assert.equal(typeof device(reader, paired.id).revokedAt, 'number', 'and propagated to the snapshot');
    } finally {
      stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a write to a sibling file in the watched directory reports no change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pairings-sibling-'));
  const filePath = path.join(dir, 'pairings.json');
  try {
    const writer = createPairingsStore({ filePath });
    writer.mintPending({ name: 'phone' });

    const reader = createPairingsStore({ filePath });
    let changes = 0;
    const stop = reader.watch(() => { changes += 1; });
    try {
      const seen = createSeenStore({ filePath: path.join(dir, 'pairings-seen.json'), throttleMs: 0 });
      seen.touch('device-1');
      await seen.pending;
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(changes, 0, 'a seen-store write must not look like a device-list change');
    } finally {
      stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a writer whose clock calls a held write lock stale refuses rather than writing through it, so every save reported as saved is on disk', () => {
  return withTempStore(({ store: holdingStore, filePath, warnings }) => {
    const skewedStore = createPairingsStore({ filePath, warn: (message) => warnings.push(message) });
    const realNowMs = clock.nowMs;
    let skewedOutcome: unknown = 'not attempted';
    const heldOutcome = holdingStore.save((doc) => {
      clock.nowMs = () => realNowMs() + 60_000;
      try {
        skewedOutcome = skewedStore.save((skewedDoc) => {
          skewedDoc.pending.push({ tokenHash: 'skewed-write', name: 'skewed', createdAt: realNowMs(), usedAt: null, expiresAt: realNowMs() + 60_000 });
          return true;
        });
      } finally {
        clock.nowMs = realNowMs;
      }
      doc.pending.push({ tokenHash: 'held-write', name: 'held', createdAt: realNowMs(), usedAt: null, expiresAt: realNowMs() + 60_000 });
      return true;
    });
    assert.notEqual(heldOutcome, null);
    const hashesOnDisk = readDoc(filePath).pending.map((record) => record.tokenHash);
    assert.equal(hashesOnDisk.includes('held-write'), true);
    assert.equal(skewedOutcome, null, 'the skewed writer wrote through a held lock');
    assert.equal(warnings.some((message) => /lock/i.test(message)), true);
  });
});

test('pairing files are created 0600 on posix', { skip: process.platform === 'win32' ? 'posix modes only' : false }, () => {
  return withTempStore(({ store, filePath }) => {
    store.mintPending({ name: 'phone' });
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  });
});

test('an open feed stays paired past 30 days while an idle device cannot refresh itself before the next sweep', async (context) => {
  const day = 86_400_000;
  let at = day;
  const now = () => at;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-idle-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'pairings.json');
  const store = createPairingsStore({ filePath, now });
  const seenStore = createSeenStore({ filePath: path.join(dir, 'seen.json'), now });
  async function pair() {
    const { device: paired, cookieValue } = await store.redeem(mintedToken(store).token);
    assert.ok(paired && cookieValue);
    const request = new IncomingMessage(new Socket());
    request.headers.cookie = `${COOKIE_NAME}=${cookieValue}`;
    return { id: paired.id, request };
  }
  const idle = await pair();
  const feed = await pair();
  const neverConnected = await pair();
  context.mock.timers.enable({ apis: ['setInterval'] });
  const auth = createRemoteAuth({ pairingsStore: store, seenStore, remote: normalizeRemoteConfig({}), remoteListenerPort: () => 3456, now });
  try {
    assert.ok(auth.isUpgradeAuthorized(feed.request));
    assert.ok(auth.authenticate(idle.request).ok);
    await seenStore.pending;
    at += 30 * day;
    assert.ok(auth.isDeviceTrusted(idle.id));
    context.mock.timers.tick(3_600_000);
    await seenStore.pending;
    at++;
    assert.equal(auth.authenticate(idle.request).ok, false);
    assert.equal(auth.isDeviceTrusted(neverConnected.id), false);
    assert.ok(auth.isDeviceTrusted(feed.id));
    const writer = createPairingsStore({ filePath, now });
    const link = mintedToken(writer);
    context.mock.timers.tick(3_600_000);
    await auth.stop();
    assert.deepEqual(writer.load().devices.map((paired) => paired.id), [feed.id]);
    assert.ok((await writer.redeem(link.token)).ok);
    assert.equal(seenStore.lastSeen(idle.id), undefined);
  } finally {
    feed.request.destroy();
    await auth.stop();
  }
});

test('unreadable activity cannot erase existing pairings on startup', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-seen-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'pairings.json');
  const seenPath = path.join(dir, 'seen.json');
  const writer = createPairingsStore({ filePath, now: () => 1 });
  const paired = await redeemedDevice(writer, mintedToken(writer).token);
  fs.writeFileSync(seenPath, '{');
  const store = createPairingsStore({ filePath });
  const auth = createRemoteAuth({ pairingsStore: store, seenStore: createSeenStore({ filePath: seenPath }), remote: normalizeRemoteConfig({}), remoteListenerPort: () => 3456 });
  assert.equal(auth.isDeviceTrusted(paired.id), false);
  await auth.stop();
  assert.equal(store.load().devices.length, 1);
  assert.equal(fs.readFileSync(seenPath, 'utf8'), '{');
});

test('cleanup recovers activity written by another server after a failed read and tolerates a clock correction', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-shared-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'pairings.json');
  const seenPath = path.join(dir, 'seen.json');
  const store = createPairingsStore({ filePath, now: () => 1 });
  const paired = await redeemedDevice(store, mintedToken(store).token);
  const now = () => 32 * 86_400_000;
  const reader = createPairingsStore({ filePath, now });
  const stale = createSeenStore({ filePath: seenPath, now });
  fs.writeFileSync(seenPath, '{');
  const recovering = createSeenStore({ filePath: seenPath, now });
  fs.unlinkSync(seenPath);
  const active = createSeenStore({ filePath: seenPath, now: () => now() + 1000 });
  active.touch(paired.id);
  await active.flush();
  for (const seenStore of [stale, recovering]) {
    await reader.pruneIdle(seenStore);
    assert.equal(seenStore.lastSeen(paired.id), now() + 1000);
    const auth = createRemoteAuth({ pairingsStore: reader, seenStore, remote: normalizeRemoteConfig({}), remoteListenerPort: () => 3456, now });
    try {
      assert.ok(auth.isDeviceTrusted(paired.id));
    } finally {
      await auth.stop();
    }
  }
  assert.equal(store.load().devices.length, 1);
});

test('a fresh link redeemed during startup waits for cleanup of older pairings', { timeout: 10000 }, async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-redeem-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'pairings.json');
  const old = createPairingsStore({ filePath, now: () => 1 });
  const legacy = await redeemedDevice(old, mintedToken(old).token);
  const store = createPairingsStore({ filePath });
  const link = mintedToken(store);
  const seenStore = createSeenStore({ filePath: path.join(dir, 'seen.json') });
  const cleanup = new EventEmitter();
  const refresh = seenStore.refresh;
  seenStore.refresh = async () => {
    cleanup.emit('locked');
    await once(cleanup, 'resume');
    return refresh();
  };
  const app = express();
  const server = createServer(app);
  const port = await listenOnLoopback(server);
  const auth = createRemoteAuth({ pairingsStore: store, seenStore, remote: normalizeRemoteConfig({}), remoteListenerPort: () => port });
  try {
    assert.equal(auth.isDeviceTrusted(legacy.id), false);
    await once(cleanup, 'locked');
    app.use((_request, _response, next) => {
      next();
      cleanup.emit('resume');
    });
    auth.mountPairRoutes(app);
    const response = await fetch(`http://127.0.0.1:${port}/pair/${link.token}`, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.ok(response.headers.has('set-cookie'));
    assert.equal(store.load().devices.length, 1);
    assert.equal(store.findDevice(legacy.id), null);
  } finally {
    cleanup.emit('resume');
    await auth.stop();
    await closeServer(server);
  }
});
