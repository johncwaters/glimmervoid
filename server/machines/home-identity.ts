import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { LinkedHomeId } from '../../shared/contracts/machines.ts';
import { HOME_IDENTITY_FILENAME } from '../core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from './config-owned-store.ts';

const HomeIdentity = z.strictObject({ homeId: LinkedHomeId });
const OWN_RECORD_NAME = 'home';

function readOrMintHomeId(configPath: string): string {
  const store = createConfigOwnedStore({ configPath, stateName: HOME_IDENTITY_FILENAME, recordSchema: HomeIdentity });
  const saved = store.recordOf(store.readSync() ?? {}, OWN_RECORD_NAME);
  if (saved !== null) return saved.homeId;
  const homeId = randomUUID();
  if (!store.save(OWN_RECORD_NAME, { homeId })) console.warn(`[machines] ${store.filePath} cannot be read or written, so linking a machine again leaves the sessions started there without an owner. Repair it, or move it away and restart.`);
  return homeId;
}

function createHomeIdentity({ configPath }: { configPath: string }): () => string {
  let homeId: string | null = null;
  return () => {
    homeId ??= readOrMintHomeId(configPath);
    return homeId;
  };
}

export { createHomeIdentity };
