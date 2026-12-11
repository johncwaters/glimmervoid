import path from 'node:path';

import { createJsonStateStore } from '../json-file.ts';
import { WrittenSecretNames } from '../../shared/contracts/secrets.ts';

interface WrittenDirectory {
  directory: string;
  project: string | null;
}

interface WrittenSecretNamesStore {
  remember(directory: string, names: readonly string[], project: string): Promise<void>;
  namesIn(directory: string): Promise<readonly string[]>;
  directoriesHolding(name: string): Promise<readonly WrittenDirectory[] | null>;
}

function createWrittenSecretNames({ filePath, log = console }: { filePath: string; log?: Pick<Console, 'warn'> }): WrittenSecretNamesStore {
  let namesByDirectory: Record<string, string[]> = {};
  let projectByDirectory: Record<string, string> = {};
  let isLoaded = false;
  const store = createJsonStateStore({
    name: 'written secret names',
    filePath,
    parse: (raw) => WrittenSecretNames.safeParse(raw).data ?? null,
    adopt: (record) => {
      namesByDirectory = { ...record?.namesByDirectory };
      projectByDirectory = { ...record?.projectByDirectory };
      isLoaded = true;
    },
    warn: (message, fields) => log.warn(`[secrets] ${message} ${JSON.stringify(fields)}`),
  });

  async function remember(directory: string, names: readonly string[], project: string): Promise<void> {
    await store.load();
    if (!isLoaded) return;
    const directoryKey = path.resolve(directory);
    namesByDirectory[directoryKey] = [...new Set([...(namesByDirectory[directoryKey] ?? []), ...names])].sort();
    projectByDirectory[directoryKey] = project;
    const record: WrittenSecretNames = { version: 1, namesByDirectory, projectByDirectory };
    await store.write(record, () => `${JSON.stringify(record, null, 2)}\n`);
  }

  async function namesIn(directory: string): Promise<readonly string[]> {
    await store.load();
    return namesByDirectory[path.resolve(directory)] ?? [];
  }

  async function directoriesHolding(name: string): Promise<readonly WrittenDirectory[] | null> {
    await store.load();
    if (!isLoaded) return null;
    return Object.entries(namesByDirectory).filter(([, names]) => names.includes(name)).map(([directory]) => ({ directory, project: projectByDirectory[directory] ?? null }));
  }

  return { remember, namesIn, directoriesHolding };
}

export { createWrittenSecretNames };
export type { WrittenDirectory, WrittenSecretNamesStore };
