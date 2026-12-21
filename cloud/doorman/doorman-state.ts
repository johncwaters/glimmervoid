import fsp from 'node:fs/promises';
import path from 'node:path';
import { DoormanTenantTable } from '../../shared/contracts/doorman.ts';
import { watchPath } from '../../server/path-watch.ts';
import { movedSecretPath } from '../../server/secrets/core/secret-files-core.ts';

type DoormanState = {
  where: string;
  lockFolder: string;
  readTable(): Promise<DoormanTenantTable>;
  watchTable(onChange: () => Promise<boolean>): () => void;
};

type DoormanStateLog = Pick<Console, 'warn'>;

const LINK_SECRET_PATTERN = /^[0-9a-f]{64}$/;
const UNWATCHABLE_TABLE_RELOAD_MS = 2_000;
const ANCESTOR_MOVE_CHECK_MS = 5_000;

async function linkSecretHexAt(linkSecretPath: string): Promise<string | null> {
  const secretHex = (await fsp.readFile(linkSecretPath, 'utf8').catch(() => '')).trim();
  return LINK_SECRET_PATTERN.test(secretHex) ? secretHex : null;
}

async function readLinkSecretHex(linkSecretPath: string): Promise<string | null> {
  return await linkSecretHexAt(movedSecretPath(linkSecretPath)) ?? linkSecretHexAt(linkSecretPath);
}

async function readTableFile(tablePath: string): Promise<DoormanTenantTable> {
  return DoormanTenantTable.parse(JSON.parse(await fsp.readFile(tablePath, 'utf8')));
}

async function folderIdentityOf(folder: string): Promise<string | null> {
  const stats = await fsp.stat(folder).catch(() => null);
  return stats?.isDirectory() ? `${stats.dev}:${stats.ino}` : null;
}

function tableMovedAwayError(tablePath: string): Error {
  return Object.assign(new Error(`${tablePath} is no longer in the folder this doorman started in`), { code: 'ENOENT' });
}

function watchTableFile(tablePath: string, onChange: () => Promise<boolean>, log: DoormanStateLog, isTableFolderMovedAway: () => Promise<boolean>): () => void {
  let fallbackReload: NodeJS.Timeout | null = null;
  const reload = () => { void onChange(); };
  const reloadOnInterval = (target: string, reason: string) => {
    if (fallbackReload !== null) return;
    log.warn(`[doorman] could not watch ${target}: ${reason}; rereading ${tablePath} every ${UNWATCHABLE_TABLE_RELOAD_MS / 1000} s instead`);
    fallbackReload = setInterval(reload, UNWATCHABLE_TABLE_RELOAD_MS);
    fallbackReload.unref();
  };
  const stopWatching = watchPath(tablePath, reload, { onUnwatchable: reloadOnInterval, onArmed: reload });
  const ancestorMoveCheck = setInterval(() => {
    void isTableFolderMovedAway().then((isMovedAway) => { if (isMovedAway) reload(); });
  }, ANCESTOR_MOVE_CHECK_MS);
  ancestorMoveCheck.unref();
  return () => {
    stopWatching();
    clearInterval(ancestorMoveCheck);
    if (fallbackReload !== null) clearInterval(fallbackReload);
    fallbackReload = null;
  };
}

function createFileDoormanState({ tablePath, log = console }: { tablePath: string; log?: DoormanStateLog }): DoormanState {
  const tableFolder = path.dirname(path.resolve(tablePath));
  let servedFolderIdentity: string | null = null;
  async function isTableFolderMovedAway(): Promise<boolean> {
    const identityNow = await folderIdentityOf(tableFolder);
    return identityNow === null || (servedFolderIdentity !== null && identityNow !== servedFolderIdentity);
  }
  async function readServedTable(): Promise<DoormanTenantTable> {
    if (await isTableFolderMovedAway()) throw tableMovedAwayError(tablePath);
    const table = await readTableFile(tablePath);
    servedFolderIdentity ??= await folderIdentityOf(tableFolder);
    return table;
  }
  return {
    where: tablePath,
    lockFolder: tableFolder,
    readTable: readServedTable,
    watchTable: (onChange) => watchTableFile(tablePath, onChange, log, isTableFolderMovedAway),
  };
}

export { createFileDoormanState, readLinkSecretHex };
