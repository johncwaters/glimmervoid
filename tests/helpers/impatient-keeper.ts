import { runTerminalKeeperCli } from '../../session/terminal-keeper/keeper.ts';

const [stateDir, absenceLimitMs] = process.argv.slice(2);
process.exitCode = await runTerminalKeeperCli({ stateDir, absenceLimitMs: Number(absenceLimitMs) });
