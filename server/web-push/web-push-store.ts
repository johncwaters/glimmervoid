import crypto from 'node:crypto';
import { WebPushStoreFile } from '../../shared/contracts/web-push.ts';
import type { WebPushSubscription } from '../../shared/contracts/web-push.ts';
import { errorMessage } from '../../shared/text.ts';
import { jsonStateLoadError, loadJsonStateFileSync, loadedJsonValue, writeJsonAtomicSync } from '../json-file.ts';
import { generateVapidKey } from './web-push-encryption.ts';

type StoredPushSubscription = WebPushStoreFile['subscriptions'][number];

function createWebPushStore(filePath: string, warn: (message: string) => void) {
  let saved: WebPushStoreFile | null = null;
  let hasReadFile = false;
  let hasWarnedUnreadable = false;

  function read(): WebPushStoreFile | null {
    if (hasReadFile) return saved;
    const outcome = loadJsonStateFileSync({ filePath, parse: (raw) => WebPushStoreFile.safeParse(raw).data ?? null });
    hasReadFile = outcome.status !== 'unreadable';
    if (outcome.status === 'quarantined') warn(`[web-push] subscriptions file was damaged, moved to ${outcome.movedTo}`);
    if (!hasReadFile && !hasWarnedUnreadable) {
      hasWarnedUnreadable = true;
      warn(`[web-push] subscriptions file is unreadable: ${errorMessage(jsonStateLoadError(outcome))}`);
    }
    saved = loadedJsonValue(outcome);
    return saved;
  }

  function save(next: WebPushStoreFile): WebPushStoreFile {
    writeJsonAtomicSync(filePath, next, { mode: 0o600, mkdir: true });
    saved = next;
    return next;
  }

  function loadOrCreate(): WebPushStoreFile {
    const stored = read();
    if (!hasReadFile) throw new Error('The push subscriptions file cannot be read. See the server log.');
    return stored ?? save({ version: 1, vapidKey: generateVapidKey(), subscriptions: [] });
  }

  function removeWhere(shouldRemove: (subscription: StoredPushSubscription) => boolean): void {
    const stored = read();
    if (!stored?.subscriptions.some(shouldRemove)) return;
    save({ ...stored, subscriptions: stored.subscriptions.filter((subscription) => !shouldRemove(subscription)) });
  }

  return {
    vapidKey: () => loadOrCreate().vapidKey,
    subscriptions: (): readonly StoredPushSubscription[] => read()?.subscriptions ?? [],
    subscribe({ endpoint, p256dh, auth, origin, isPhone }: WebPushSubscription, deviceId: string | null): void {
      const current = loadOrCreate();
      const known = current.subscriptions.find((stored) => stored.endpoint === endpoint);
      const isUnchanged = known?.p256dh === p256dh && known.auth === auth && known.origin === origin && known.isPhone === isPhone && known.deviceId === deviceId;
      if (isUnchanged) return;
      const updated = { id: known?.id ?? crypto.randomUUID(), deviceId, endpoint, p256dh, auth, origin, isPhone };
      save({ ...current, subscriptions: [...current.subscriptions.filter((stored) => stored !== known), updated] });
    },
    unsubscribe: (endpoint: string) => removeWhere((stored) => stored.endpoint === endpoint),
    remove: (subscriptionId: string) => removeWhere((stored) => stored.id === subscriptionId),
  };
}

export { createWebPushStore };
export type { StoredPushSubscription };
