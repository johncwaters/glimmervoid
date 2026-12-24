import fs from 'node:fs';
import path from 'node:path';

import { glimmervoidStatePath } from './glimmervoid-state.ts';
import { PAIRINGS_FILENAME, PAIRINGS_SEEN_FILENAME } from './core/glimmervoid-state-core.ts';
import { watchPath } from './path-watch.ts';
import {
  decideRedemption, hashSecret, mintDeviceCredential, mintPairingToken,
} from './core/pairing-token.ts';
import type { RandomBytes } from './core/pairing-token.ts';
import { jsonStateLoadError, loadJsonStateFileSync, writeJsonAtomic, writeJsonAtomicSync } from './json-file.ts';
import { errorLabel, errorMessage } from '../shared/text.ts';
import { isRecord } from '../shared/coerce.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../shared/timer-deps.ts';
import type { ClearIntervalFn, SetIntervalFn } from '../shared/timer-deps.ts';
import { clock } from '../shared/clock.ts';
import { takeFileWriteLock } from './file-write-lock.ts';
import { splitEntriesByReadability } from './core/unread-entries-core.ts';
import { PairingsFile } from '../shared/contracts/pairings.ts';

type PendingPairing = {
  tokenHash: string;
  name: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
};

type PairedDevice = {
  id: string;
  secretHash: string;
  name: string;
  createdAt: number;
  revokedAt: number | null;
};

interface PairingsDocument {
  version: number;
  pending: PendingPairing[];
  devices: PairedDevice[];
}

interface PairingsFileAsRead {
  doc: PairingsDocument;
  fileAsRead: PairingsFile | null;
  unreadPending: unknown[];
  unreadDevices: unknown[];
}

interface RedeemOutcome {
  ok: boolean;
  reason: string | null;
  device: PairedDevice | null;
  cookieValue?: string;
}

interface PairingsStore {
  path: string;
  load(): PairingsDocument;
  save(mutator: (document: PairingsDocument) => boolean): PairingsDocument | null;
  mintPending(options?: { name?: string; ttlMs?: number }): { token: string; expiresAt: number; name: string } | null;
  redeem(token: unknown, options?: { fallbackName?: string }): RedeemOutcome;
  findDevice(id: unknown): PairedDevice | null;
  listDevices(): PairedDevice[];
  revokeDevice(id: string): { ok: boolean; reason: string | null };
  prunePending(): number;
  watch(onChange?: ((snapshot: PairingsDocument) => void) | null): () => void;
  readonly snapshot: PairingsDocument;
}

interface SeenStore {
  touch(deviceId: string): void;
  readAll(): Record<string, number>;
  readonly pending: Promise<void> | null;
}

const SNAPSHOT_RELOAD_MS = 30000;

const REVOCATION_PROPAGATION_SECONDS = Math.ceil(SNAPSHOT_RELOAD_MS / 1000);

const LOCK_MAX_ATTEMPTS = 10;

function emptyDoc(): PairingsDocument {
  return { version: 1, pending: [], devices: [] };
}

function defaultPairingsPath(): string {
  return glimmervoidStatePath(PAIRINGS_FILENAME);
}

function defaultSeenPath(): string {
  return glimmervoidStatePath(PAIRINGS_SEEN_FILENAME);
}

function readPendingPairing(rawEntry: unknown): PendingPairing | null {
  return isRecord(rawEntry) && typeof rawEntry.tokenHash === 'string' ? rawEntry as PendingPairing : null;
}

function readPairedDevice(rawEntry: unknown): PairedDevice | null {
  return isRecord(rawEntry) && typeof rawEntry.id === 'string' ? rawEntry as PairedDevice : null;
}

function emptyFileAsRead(): PairingsFileAsRead {
  return { doc: emptyDoc(), fileAsRead: null, unreadPending: [], unreadDevices: [] };
}

function readPairingsFile(raw: unknown): PairingsFileAsRead | null {
  const fileAsRead = PairingsFile.safeParse(raw).data;
  if (!fileAsRead) return null;
  const pending = splitEntriesByReadability(fileAsRead.pending, readPendingPairing);
  const devices = splitEntriesByReadability(fileAsRead.devices, readPairedDevice);
  return {
    doc: { version: 1, pending: pending.understood, devices: devices.understood },
    fileAsRead,
    unreadPending: pending.unread,
    unreadDevices: devices.unread,
  };
}

function fileToWrite(asRead: PairingsFileAsRead, doc: PairingsDocument): PairingsFile {
  return {
    ...asRead.fileAsRead,
    version: 1,
    pending: [...asRead.unreadPending, ...doc.pending],
    devices: [...asRead.unreadDevices, ...doc.devices],
  };
}

function revokeInDocument(doc: PairingsDocument, deviceId: string, revokedAt: number): boolean {
  const device = doc.devices.find((pairedDevice) => pairedDevice.id === deviceId);
  if (!device) return false;
  device.revokedAt = revokedAt;
  doc.pending = [];
  return true;
}

function pairingsSignature(doc: unknown): string {
  return JSON.stringify((readPairingsFile(doc) ?? emptyFileAsRead()).doc);
}

function createPairingsStore({
  filePath = defaultPairingsPath(),
  now = clock.nowMs,
  randomBytes,
  warn = console.warn,
  setIntervalFn = DEFAULT_TIMER_FNS.setIntervalFn,
  clearIntervalFn = DEFAULT_TIMER_FNS.clearIntervalFn,
}: {
  filePath?: string;
  now?: () => number;
  randomBytes?: RandomBytes;
  warn?: (message: string) => void;
  setIntervalFn?: SetIntervalFn;
  clearIntervalFn?: ClearIntervalFn;
} = {}): PairingsStore {
  const pairingsPath = filePath;
  let snapshot = emptyDoc();

  function readPairingsFileWarningOnOtherVersion(raw: unknown): PairingsFileAsRead | null {
    const asRead = readPairingsFile(raw);
    if (asRead === null && isRecord(raw) && raw.version !== 1) {
      warn(`[pairings] ${pairingsPath} was written by another Glimmervoid, version ${String(raw.version)} - trusting no paired device in it and writing nothing over it`);
    }
    return asRead;
  }

  function readDocSync(): { asRead: PairingsFileAsRead; corrupt: boolean } {
    const outcome = loadJsonStateFileSync({ filePath: pairingsPath, fsSync: fs, parse: readPairingsFileWarningOnOtherVersion, quarantine: false, includeNotDir: false });
    if (outcome.status === 'missing') return { asRead: emptyFileAsRead(), corrupt: false };
    if (outcome.status === 'loaded') return { asRead: outcome.value, corrupt: false };
    if (outcome.status === 'corrupt') {
      warn(`[pairings] Unreadable ${pairingsPath}: ${errorMessage(outcome.error)} - treating as no paired devices`);
      return { asRead: emptyFileAsRead(), corrupt: true };
    }
    warn(`[pairings] Failed to read ${pairingsPath}: ${errorLabel(jsonStateLoadError(outcome))}`);
    return { asRead: emptyFileAsRead(), corrupt: true };
  }

  function load(): PairingsDocument {
    snapshot = readDocSync().asRead.doc;
    return snapshot;
  }

  function ensureDir(): void {
    fs.mkdirSync(path.dirname(pairingsPath), { recursive: true, mode: 0o700 });
  }

  function save(mutator: (document: PairingsDocument) => boolean): PairingsDocument | null {
    try {
      ensureDir();
    } catch (err) {
      warn(`[pairings] Failed to create ${path.dirname(pairingsPath)}: ${errorLabel(err)}`);
      return null;
    }
    const lock = takeFileWriteLock(pairingsPath, { attempts: LOCK_MAX_ATTEMPTS, label: 'pairings', warn });
    if (lock === null) {
      warn('[pairings] Another process holds the pairings write lock - nothing was written');
      return null;
    }
    try {
      const { asRead, corrupt } = readDocSync();
      const { doc } = asRead;
      if (corrupt) {
        warn('[pairings] Refusing to write over an unreadable pairings file');
        return null;
      }
      if (!mutator(doc)) {
        snapshot = doc;
        return doc;
      }
      writeJsonAtomicSync(pairingsPath, fileToWrite(asRead, doc), { mode: 0o600 });
      snapshot = doc;
      return doc;
    } catch (err) {
      warn(`[pairings] Failed to write ${pairingsPath}: ${errorLabel(err)}`);
      return null;
    } finally {
      lock.release();
    }
  }

  function isDeadPending(record: PendingPairing | null | undefined, at: number): boolean {
    if (!record) return true;
    if (record.usedAt) return true;
    return typeof record.expiresAt === 'number' && at > record.expiresAt;
  }

  function mintPending({ name = '', ttlMs }: { name?: string; ttlMs?: number } = {}) {
    const minted = mintPairingToken({ now: now(), ttlMs, randomBytes });
    const written = save((doc) => {
      doc.pending = doc.pending.filter((p) => !isDeadPending(p, now()));
      doc.pending.push({
        tokenHash: minted.tokenHash,
        name: String(name || ''),
        createdAt: minted.createdAt,
        expiresAt: minted.expiresAt,
        usedAt: null,
      });
      return true;
    });
    if (!written) return null;
    return { token: minted.token, expiresAt: minted.expiresAt, name: String(name || '') };
  }

  function redeem(token: unknown, { fallbackName = '' }: { fallbackName?: string } = {}): RedeemOutcome {
    const tokenHash = hashSecret(token);
    let outcome: RedeemOutcome = { ok: false, reason: 'unknown', device: null };
    const written = save((doc) => {
      const record = doc.pending.find((p) => p.tokenHash === tokenHash) || null;
      const verdict = decideRedemption({ record, now: now() });
      if (!verdict.ok) {
        outcome = { ok: false, reason: verdict.reason, device: null };
        return false;
      }
      if (!record) return false;
      const credential = mintDeviceCredential({ randomBytes });
      record.usedAt = now();
      const device: PairedDevice = {
        id: credential.id,
        secretHash: credential.secretHash,
        name: record.name || String(fallbackName || '') || 'unnamed device',
        createdAt: now(),
        revokedAt: null,
      };
      doc.devices.push(device);
      outcome = { ok: true, reason: null, device, cookieValue: credential.cookieValue };
      return true;
    });
    if (!written) return { ok: false, reason: 'write-failed', device: null };
    return outcome;
  }

  function findDevice(id: unknown): PairedDevice | null {
    if (typeof id !== 'string' || id === '') return null;
    return snapshot.devices.find((d) => d.id === id) || null;
  }

  function listDevices(): PairedDevice[] {
    return snapshot.devices.map((d) => ({ ...d }));
  }

  function revokeDevice(id: string): { ok: boolean; reason: string | null } {
    let found = false;
    const written = save((doc) => {
      found = revokeInDocument(doc, id, now());
      return found;
    });
    if (!written) return { ok: false, reason: 'write-failed' };
    if (!found) return { ok: false, reason: 'unknown' };
    return { ok: true, reason: null };
  }

  function prunePending(): number {
    const at = now();
    let removed = 0;
    save((doc) => {
      const kept = doc.pending.filter((p) => !isDeadPending(p, at));
      removed = doc.pending.length - kept.length;
      if (removed === 0) return false;
      doc.pending = kept;
      return true;
    });
    return removed;
  }

  function watch(onChange?: ((snapshot: PairingsDocument) => void) | null): () => void {
    let fallbackReload: NodeJS.Timeout | null = null;
    let lastSignature = pairingsSignature(snapshot);

    function refresh(): void {
      load();
      const signature = pairingsSignature(snapshot);
      if (signature === lastSignature) return;
      lastSignature = signature;
      if (onChange) onChange(snapshot);
    }

    function reloadOnInterval(target: string, reason: string): void {
      if (fallbackReload) return;
      warn(`[pairings] Failed to watch ${target}: ${reason} - falling back to the ${REVOCATION_PROPAGATION_SECONDS}s reload interval`);
      fallbackReload = setIntervalFn(refresh, SNAPSHOT_RELOAD_MS);
      unrefTimer(fallbackReload);
    }

    const stopWatching = watchPath(pairingsPath, refresh, { debounceMs: 200, onUnwatchable: reloadOnInterval });
    return function stop() {
      stopWatching();
      if (fallbackReload) clearIntervalFn(fallbackReload);
      fallbackReload = null;
    };
  }

  load();

  return {
    path: pairingsPath,
    load, save, mintPending, redeem, findDevice, listDevices, revokeDevice, prunePending, watch,
    get snapshot() { return snapshot; },
  };
}

function createSeenStore({
  filePath = defaultSeenPath(),
  throttleMs = 60000,
  now = clock.nowMs,
}: { filePath?: string; throttleMs?: number; now?: () => number } = {}): SeenStore {
  const lastWriteByDevice = new Map<string, number>();
  let pending: Promise<void> | null = null;

  function readAll(): Record<string, number> {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (isRecord(parsed)) return parsed as Record<string, number>;
      return {};
    } catch {
      return {};
    }
  }

  const doc = readAll();

  function touch(deviceId: string): void {
    if (!deviceId) return;
    const at = now();
    const last = lastWriteByDevice.get(deviceId);
    if (last != null && at - last < throttleMs) return;
    lastWriteByDevice.set(deviceId, at);
    doc[deviceId] = at;
    pending = (pending ?? Promise.resolve())
      .then(() => writeJsonAtomic(filePath, doc, { mode: 0o600 }))
      .catch(() => {  });
  }

  return { touch, readAll, get pending() { return pending; } };
}

export {
  REVOCATION_PROPAGATION_SECONDS,
  createPairingsStore,
  createSeenStore,
  defaultPairingsPath,
  defaultSeenPath,
  pairingsSignature,
};
export type { PairedDevice, PairingsStore, SeenStore };
