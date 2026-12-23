function createMemoryStorage(): Storage {
  const valueByKey = new Map<string, string>();
  return {
    get length() { return valueByKey.size; },
    clear: () => valueByKey.clear(),
    getItem: (key) => valueByKey.get(key) ?? null,
    key: (index) => [...valueByKey.keys()][index] ?? null,
    removeItem: (key) => { valueByKey.delete(key); },
    setItem: (key, value) => { valueByKey.set(key, value); },
  };
}

function storageOrMemory(readBrowserStorage: () => Storage): () => Storage {
  let memoryStorage: Storage | null = null;
  return () => {
    try {
      return readBrowserStorage();
    } catch {
      memoryStorage ??= createMemoryStorage();
      return memoryStorage;
    }
  };
}

const persistentStorage = storageOrMemory(() => localStorage);
const tabStorage = storageOrMemory(() => sessionStorage);

export function getJSON<Fallback>(key: string, fallback: Fallback): Fallback {
  try {
    const raw = persistentStorage().getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function setJSON(key: string, value: unknown) {
  try {
    persistentStorage().setItem(key, JSON.stringify(value));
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

export function setString(key: string, value: string): void {
  writeStringTo(persistentStorage(), key, value);
}

export function removeKeysWithPrefix(prefix: string, shouldKeepKey: (key: string) => boolean): void {
  removeKeysWithPrefixFrom(persistentStorage(), prefix, shouldKeepKey);
}

export function getSessionStorage(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

export function getSessionString(key: string): string {
  return readStringFrom(tabStorage(), key);
}

export function setSessionString(key: string, value: string): void {
  writeStringTo(tabStorage(), key, value);
}

export function removeSessionKeysWithPrefix(prefix: string, shouldKeepKey: (key: string) => boolean): void {
  removeKeysWithPrefixFrom(tabStorage(), prefix, shouldKeepKey);
}

export const localStorageBackend: Pick<Storage, 'getItem' | 'setItem'> = {
  getItem: (key) => persistentStorage().getItem(key),
  setItem: (key, value) => persistentStorage().setItem(key, value),
};
