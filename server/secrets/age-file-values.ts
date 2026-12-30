import { errorMessage } from '../../shared/text.ts';
import type { AgeFileRemove, AgeFileUpdate, SecretSource } from '../../shared/contracts/secrets.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import type { ReadOutcome, SaveFailure } from './core/fnox-core.ts';
import { commandValueProblem } from './core/secrets-command-core.ts';

interface AgeFilePort {
  readSecret: (source: SecretSource, name: string) => Promise<ReadOutcome>;
  saveToAgeFile?: (name: string, value: string) => Promise<SaveFailure | null>;
  removeFromAgeFile?: (name: string) => Promise<SaveFailure | null>;
  listAgeFileNames?: () => Promise<string[]>;
}

interface AgeFileValuesOptions extends AgeFilePort {
  currentSource: () => SecretSource | null;
  warn: (message: string) => void;
  onListed: () => void;
}

const AGE_SOURCE: SecretSource = { manager: 'age' };
const CANNOT_SAVE: SaveFailure = { message: 'Glimmervoid cannot save values on this host', detail: '' };
const CANNOT_REMOVE: SaveFailure = { message: 'Glimmervoid cannot remove values on this host', detail: '' };

function refusalOf(failure: SaveFailure | null): string | null {
  if (failure === null) return null;
  return failure.detail === '' ? `${failure.message}.` : `${failure.message}: ${failure.detail}`;
}

function createAgeFileList({ listAgeFileNames, warn, onListed }: Required<Pick<AgeFileValuesOptions, 'listAgeFileNames' | 'warn' | 'onListed'>>) {
  let names: string[] = [];
  let isStale = true;
  let pendingList: Promise<void> | null = null;

  async function read(): Promise<void> {
    try {
      names = await listAgeFileNames();
      isStale = false;
      onListed();
    } catch (error) {
      isStale = true;
      warn(`[vault] could not list the names in the Glimmervoid vault: ${errorMessage(error)}`);
    }
  }

  return {
    read,
    refresh: (): Promise<void> => {
      pendingList ??= read().finally(() => { pendingList = null; });
      return pendingList;
    },
    isStale: (): boolean => isStale,
    names: (): string[] => [...names],
  };
}

function createAgeFileValues({ currentSource, readSecret, saveToAgeFile = async () => CANNOT_SAVE, removeFromAgeFile = async () => CANNOT_REMOVE, listAgeFileNames = async () => [], warn, onListed }: AgeFileValuesOptions) {
  const list = createAgeFileList({ listAgeFileNames, warn, onListed });
  const changes = createSerialQueue();
  const isAgeSource = (): boolean => currentSource()?.manager === 'age';

  async function isHolding(name: string, value: string): Promise<boolean> {
    const outcome = await readSecret(AGE_SOURCE, name);
    return 'value' in outcome && outcome.value === value;
  }

  async function save(name: string, value: string): Promise<string | null> {
    return refusalOf(await changes.run(() => saveToAgeFile(name, value)));
  }

  async function saveUnlessStored(name: string, value: string): Promise<boolean> {
    const isStored = (await listAgeFileNames()).includes(name);
    if (!isStored && await saveToAgeFile(name, value) !== null) return false;
    return isHolding(name, value);
  }

  return {
    list,
    isAgeSource,
    save,
    storedNames: listAgeFileNames,
    unsaved: (names: readonly string[]): string[] => (!isAgeSource() || list.isStale() ? [] : names.filter((name) => !list.names().includes(name))),
    take: async (name: string, value: string): Promise<boolean> => {
      if (!isAgeSource() || commandValueProblem(name, value, process.platform)) return false;
      const isHeld = await changes.run(() => saveUnlessStored(name, value));
      await list.refresh();
      return isHeld;
    },
    removeIfHolding: async (name: string, value: string): Promise<string | null> => {
      const refusal = await changes.run(async () => (await isHolding(name, value) ? refusalOf(await removeFromAgeFile(name)) : 'its value changed meanwhile'));
      await list.refresh();
      return refusal;
    },
    remove: async ({ name }: AgeFileRemove): Promise<string | null> => {
      const refusal = refusalOf(await changes.run(() => removeFromAgeFile(name)));
      await list.refresh();
      return refusal;
    },
    update: async ({ name, value }: AgeFileUpdate): Promise<string | null> => {
      if (!isAgeSource()) return 'Glimmervoid reads secrets from 1Password, so update the item there.';
      const trimmed = value.trim();
      const problem = commandValueProblem(name, trimmed, process.platform);
      if (problem) return problem;
      const refusal = await save(name, trimmed);
      await list.refresh();
      return refusal;
    },
  };
}

export { createAgeFileValues };
export type { AgeFilePort };
