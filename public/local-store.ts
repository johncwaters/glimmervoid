export function getJSON<Fallback>(key: string, fallback: Fallback): Fallback {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function setJSON(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
  }
}

function readStringFrom(storage: Storage, key: string): string {
  try {
    return storage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStringTo(storage: Storage, key: string, value: string): void {
  try {
    if (value === '') {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, value);
  } catch {
  }
}

function removeKeysWithPrefixFrom(storage: Storage, prefix: string, shouldKeepKey: (key: string) => boolean): void {
  try {
    const keysToRemove: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(prefix) && !shouldKeepKey(key)) keysToRemove.push(key);
    }
    for (const key of keysToRemove) storage.removeItem(key);
  } catch {
  }
}

export function getString(key: string): string {
  return readStringFrom(localStorage, key);
}

export function setString(key: string, value: string): void {
  writeStringTo(localStorage, key, value);
}

export function removeKeysWithPrefix(prefix: string, shouldKeepKey: (key: string) => boolean): void {
  removeKeysWithPrefixFrom(localStorage, prefix, shouldKeepKey);
}

export function getSessionStorage(): Storage {
  return window.sessionStorage;
}

export function getSessionString(key: string): string {
  return typeof sessionStorage === 'undefined' ? '' : readStringFrom(sessionStorage, key);
}

export function setSessionString(key: string, value: string): void {
  if (typeof sessionStorage === 'undefined') return;
  writeStringTo(sessionStorage, key, value);
}

export function removeSessionKeysWithPrefix(prefix: string, shouldKeepKey: (key: string) => boolean): void {
  if (typeof sessionStorage === 'undefined') return;
  removeKeysWithPrefixFrom(sessionStorage, prefix, shouldKeepKey);
}

export const localStorageBackend: Pick<Storage, 'getItem' | 'setItem'> = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
};
