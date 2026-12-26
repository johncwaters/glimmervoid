import { connectTerminalKeeper } from '../../session/terminal-keeper/keeper-client.ts';
import type { TerminalKeeperClient } from '../../session/terminal-keeper/keeper-client.ts';

interface PrintingProgram {
  name: string;
  lineCount: number;
  exitsBy: 'itself' | 'input';
}

const PROGRAM_EXIT_CODE = 7;
const PRINT_ONCE_TOLD = `
  const [port, name, lineCount, exitsBy] = process.argv.slice(1);
  process.on('SIGHUP', () => {});
  const test = require('node:net').connect(Number(port), '127.0.0.1', () => test.write(name));
  test.once('close', () => process.exit(1));
  test.once('data', () => {
    const lines = Array.from({ length: Number(lineCount) }, (_, index) => String(index).padStart(9, '0') + '\\n');
    process.stdout.write(lines.join(''), () => { if (exitsBy === 'itself') process.exit(${PROGRAM_EXIT_CODE}); });
  });
  if (exitsBy === 'input') process.stdin.setRawMode(true).once('data', () => process.exit(${PROGRAM_EXIT_CODE}));
`;

function linesOnTerminal({ lineCount }: PrintingProgram): string {
  return Array.from({ length: lineCount }, (_, index) => `${String(index).padStart(9, '0')}\r\n`).join('');
}

function definedEnvironment(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
}

async function startProgram(keeper: TerminalKeeperClient, port: string, { name, lineCount, exitsBy }: PrintingProgram, { cols = 80 } = {}) {
  const terminal = await keeper.spawn({
    file: process.execPath,
    args: ['-e', PRINT_ONCE_TOLD, port, name, String(lineCount), exitsBy],
    env: definedEnvironment(),
    cwd: process.cwd(),
    terminalName: 'xterm-256color',
    cols,
    rows: 24,
  });
  terminal.record(name);
  return terminal;
}

async function runAsServer([stateDir, port, programs]: string[]): Promise<void> {
  const keeper = await connectTerminalKeeper({ stateDir });
  if (keeper === null) throw new Error('no terminal keeper');
  for (const program of JSON.parse(programs) as PrintingProgram[]) await startProgram(keeper, port, program);
}

if (import.meta.main) await runAsServer(process.argv.slice(2));

export { linesOnTerminal, PROGRAM_EXIT_CODE, startProgram };
export type { PrintingProgram };
