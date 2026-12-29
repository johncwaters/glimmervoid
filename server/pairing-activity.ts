import { clock } from '../shared/clock.ts';
import { isRecord } from '../shared/coerce.ts';
import { errorLabel } from '../shared/text.ts';
import { PAIRINGS_SEEN_FILENAME } from './core/glimmervoid-state-core.ts';
import { takeFileWriteLockInBackground } from './file-write-lock.ts';
import { glimmervoidStatePath } from './glimmervoid-state.ts';
import { loadJsonStateFile, loadJsonStateFileSync, writeJsonAtomic } from './json-file.ts';

interface SeenStore {
  touch(deviceId: string): void;
  retryStartupRead(): void;
  readonly readable: boolean;
  lastSeen(deviceId: string): number | undefined;
  refresh(): Promise<boolean>;
  forget(ids: string[]): void;
  flush(): Promise<void> | null;
  readonly pending: Promise<void> | null;
}

function defaultSeenPath(): string {
  return glimmervoidStatePath(PAIRINGS_SEEN_FILENAME);
}

function latestActivity(disk: number | undefined, local: number | null | undefined): number | undefined {
  if (local === null) return undefined;
  if (local === undefined || disk === undefined) return local ?? disk;
  return Math.max(local, disk);
}

function activityFile(filePath: string) {
  const options = {
    filePath, quarantine: false, includeNotDir: false,
    parse: (raw: unknown) => isRecord(raw) && Object.values(raw).every(Number.isFinite) ? raw as Record<string, number> : null,
  };
  let snapshot = loadJsonStateFileSync(options);
  const changes = new Map<string, number | null>();

  function retryStartupRead(): void {
    if (snapshot.status === 'unreadable') snapshot = loadJsonStateFileSync(options);
  }

  function lastSeen(id: string): number | undefined {
    return latestActivity(snapshot.status === 'loaded' ? snapshot.value[id] : undefined, changes.get(id));
  }

  async function refresh(): Promise<boolean> {
    const loaded = await loadJsonStateFile(options);
    if (loaded.status !== 'loaded' && loaded.status !== 'missing') {
      console.warn('[pairings] Cannot read device activity. Deferring cleanup and writes until it recovers.');
      return false;
    }
    snapshot = loaded;
    return true;
  }

  async function writeChanges(): Promise<void> {
    const lock = await takeFileWriteLockInBackground(filePath, { attempts: 10, label: 'pairings-seen', requireLock: true, warn: console.warn });
    if (!lock) return;
    try {
      if (!await refresh()) return;
      const doc = snapshot.status === 'loaded' ? { ...snapshot.value } : {};
      const batch = new Map(changes);
      for (const [id, value] of batch) {
        if (value === null) {
          delete doc[id];
          continue;
        }
        doc[id] = Math.max(value, doc[id] ?? value);
      }
      await writeJsonAtomic(filePath, doc, { mode: 0o600 });
      snapshot = { status: 'loaded', value: doc };
      for (const [id, value] of batch) {
        if (changes.get(id) === value) changes.delete(id);
      }
    } finally {
      await lock.release();
    }
  }

  return {
    changes, retryStartupRead, lastSeen, refresh, writeChanges,
    get readable() { return snapshot.status === 'loaded' || snapshot.status === 'missing'; },
  };
}

function createSeenStore({
  filePath = defaultSeenPath(),
  throttleMs = 60000,
  now = clock.nowMs,
}: { filePath?: string; throttleMs?: number; now?: () => number } = {}): SeenStore {
  const activity = activityFile(filePath);
  const { changes, writeChanges, retryStartupRead, lastSeen, refresh } = activity;
  const lastWriteByDevice = new Map<string, number>();
  let pending: Promise<void> | null = null;
  let isQueued = false;

  function persist(): void {
    if (isQueued || !changes.size) return;
    isQueued = true;
    pending = (pending ?? Promise.resolve())
      .then(() => {
        isQueued = false;
        return writeChanges();
      })
      .catch((error: unknown) => {
        lastWriteByDevice.clear();
        console.warn(`[pairings] Could not save last activity: ${errorLabel(error)}`);
      });
  }

  function forget(ids: string[]): void {
    for (const id of ids) {
      lastWriteByDevice.delete(id);
      changes.set(id, null);
    }
    persist();
  }

  function touch(deviceId: string): void {
    if (!deviceId) return;
    const at = now();
    changes.set(deviceId, at);
    const last = lastWriteByDevice.get(deviceId);
    if (last != null && at - last < throttleMs) return;
    lastWriteByDevice.set(deviceId, at);
    persist();
  }

  function flush(): Promise<void> | null {
    persist();
    return pending;
  }

  return { touch, forget, retryStartupRead, get readable() { return activity.readable; }, refresh, flush, lastSeen, get pending() { return pending; } };
}

export { createSeenStore, defaultSeenPath };
export type { SeenStore };
