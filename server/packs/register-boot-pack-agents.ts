import fs from 'node:fs';
import { setCustomAgents } from '../../session/adapters/index.ts';
import { errorMessage } from '../../shared/text.ts';
import { glimmervoidHomeDir } from '../config-store.ts';
import { decideConfigPath } from '../core/config-path-core.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { packPathsOf } from '../github/core/pr-flows-core.ts';
import { packsStatePath } from './pack-files.ts';
import { createPackStore } from './pack-store.ts';

async function listedPackPaths(homeDir: string): Promise<string[]> {
  const configPath = decideConfigPath({ env: process.env, homeDir }, (candidate) => fs.existsSync(candidate)).path;
  if (configPath === null) return [];
  return packPathsOf(parseJsonOrNull(await fs.promises.readFile(configPath, 'utf8').catch(() => 'null')));
}

async function registerBootPackAgents(): Promise<void> {
  const homeDir = glimmervoidHomeDir();
  const packStore = createPackStore({ homeDir, statePath: packsStatePath(homeDir), env: process.env, log: console });
  try {
    await packStore.loadAtBoot(() => listedPackPaths(homeDir));
    setCustomAgents(packStore.agentClisInUse());
  } catch (error) {
    console.warn(`[packs] sessions of pack agents start late: ${errorMessage(error)}`);
  } finally {
    packStore.stop();
  }
}

export { registerBootPackAgents };
