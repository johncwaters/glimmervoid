import fs from 'node:fs';
import path from 'node:path';
import { glimmervoidHomeDir } from '../../server/config/config-file.ts';
import { PACKS_DIR_NAME, packsStatePath, readPackDir } from '../../server/packs/pack-files.ts';
import type { AgentCliDeclaration } from '../../shared/contracts/agent-cli.ts';

async function installApprovedAgentPack(packName: string, agentCli: Omit<AgentCliDeclaration, 'args'> & { args?: string[] }): Promise<() => void> {
  const homeDir = glimmervoidHomeDir();
  const packDir = path.join(homeDir, PACKS_DIR_NAME, packName);
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify({ name: packName, version: 1, agentClis: [agentCli] }), 'utf8');
  const read = await readPackDir(packDir, process.env);
  if (!read.ok) throw new Error(`the ${packName} pack did not parse: ${read.errors.join('; ')}`);
  const statePath = packsStatePath(homeDir);
  const savedState = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null;
  fs.writeFileSync(statePath, JSON.stringify({ approvedFingerprints: [read.pack.fingerprint] }), 'utf8');
  return () => {
    fs.rmSync(packDir, { recursive: true, force: true });
    if (savedState === null) fs.rmSync(statePath, { force: true });
    if (savedState !== null) fs.writeFileSync(statePath, savedState, 'utf8');
  };
}

export { installApprovedAgentPack };
