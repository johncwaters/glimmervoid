interface EntriesByReadability<T> {
  understood: T[];
  unread: unknown[];
}

function splitEntriesByReadability<T>(rawEntries: readonly unknown[], readEntry: (rawEntry: unknown) => T | null): EntriesByReadability<T> {
  const understood: T[] = [];
  const unread: unknown[] = [];
  for (const rawEntry of rawEntries) {
    const understoodEntry = readEntry(rawEntry);
    if (understoodEntry === null) {
      unread.push(rawEntry);
      continue;
    }
    understood.push(understoodEntry);
  }
  return { understood, unread };
}

export { splitEntriesByReadability };
export type { EntriesByReadability };
