const DEFAULT_CLAIM_TTL_MS = 4000;

export function claimKey(session: unknown, category: unknown) {
  return `glimmervoid-notify-claim-${session || ''}-${category || ''}`;
}

export function isNotificationClaimed(store: Pick<Storage, 'getItem'>, key: string, now: number, ttlMs = DEFAULT_CLAIM_TTL_MS) {
  try {
    const raw = store.getItem(key);
    if (!raw) return false;
    const prev = Number(raw);
    return Number.isFinite(prev) && now - prev < ttlMs;
  } catch {
    return false;
  }
}

export function claimNotification(store: Pick<Storage, 'getItem' | 'setItem'>, key: string, now: number, ttlMs = DEFAULT_CLAIM_TTL_MS) {
  try {
    if (isNotificationClaimed(store, key, now, ttlMs)) return false;
    store.setItem(key, String(now));
    return true;
  } catch {
    return true;
  }
}
