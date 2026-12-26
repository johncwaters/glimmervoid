import fs from 'node:fs';
import path from 'node:path';

import { HOME_OWNER_KEEPER_FOLDER_NAME, TERMINAL_KEEPER_ADDRESS_FILE_NAME, TerminalKeeperAddress } from '../../shared/contracts/terminal-keeper.ts';

const CLOCK_TICK_MS = 10;

interface TerminalKeeperCost {
  cpuMs: number;
  rssMb: number;
}

function terminalKeeperFolderOf(stateFolder: string): string {
  return path.join(stateFolder, 'terminal-keeper');
}

function readTerminalKeeperCost(stateFolder: string): TerminalKeeperCost | null {
  const addressPath = path.join(terminalKeeperFolderOf(stateFolder), HOME_OWNER_KEEPER_FOLDER_NAME, TERMINAL_KEEPER_ADDRESS_FILE_NAME);
  if (process.platform !== 'linux' || !fs.existsSync(addressPath)) return null;
  const { pid } = TerminalKeeperAddress.parse(JSON.parse(fs.readFileSync(addressPath, 'utf8')));
  const processStat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fieldsAfterName = processStat.slice(processStat.lastIndexOf(')') + 2).split(' ');
  const [, residentKilobytes] = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8')) ?? [];
  return { cpuMs: (Number(fieldsAfterName[11]) + Number(fieldsAfterName[12])) * CLOCK_TICK_MS, rssMb: (Number(residentKilobytes) * 1024) / 1_000_000 };
}

function preventTerminalKeeper(stateFolder: string): void {
  fs.mkdirSync(stateFolder, { recursive: true });
  fs.writeFileSync(terminalKeeperFolderOf(stateFolder), 'a file here keeps a terminal keeper from starting');
}

export { preventTerminalKeeper, readTerminalKeeperCost };
