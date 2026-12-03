import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from './child-process-safe.ts';
import { withAgentFooter } from './core/gh-footer-core.ts';

const STDIN_DESCRIPTOR = 0;
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

type RealGhEnd = { exitCode: number; signal: NodeJS.Signals | null };

function runRealGh(realGhPath: string, ghArgs: readonly string[]): Promise<RealGhEnd> {
  return new Promise((resolve) => {
    const child = spawn(realGhPath, [...ghArgs], { stdio: 'inherit' });
    const forwardSignal = (signal: NodeJS.Signals) => { child.kill(signal); };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forwardSignal);
    const settle = (end: RealGhEnd) => {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forwardSignal);
      resolve(end);
    };
    child.once('error', (error) => {
      console.error(`gh: could not start ${realGhPath}: ${error.message}`);
      settle({ exitCode: 127, signal: null });
    });
    child.once('exit', (code, signal) => { settle({ exitCode: code ?? 1, signal }); });
  });
}

function footedArgsOrOriginal(ghArgs: readonly string[], writeTempText: (text: string) => string): readonly string[] {
  try {
    return withAgentFooter(ghArgs, { readText: (filePath) => readFileSync(filePath === '-' ? STDIN_DESCRIPTOR : filePath, 'utf8'), writeTempText });
  } catch (error) {
    console.error(`gh: posting without the Glimmervoid footer: ${error instanceof Error ? error.message : String(error)}`);
    return ghArgs;
  }
}

async function runGhPostCli(args: readonly string[]): Promise<number> {
  const [realGhPath, ...ghArgs] = args;
  if (!realGhPath) {
    console.error('gh-post: the real gh path is missing');
    return 2;
  }
  const bodyDirectory = mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-gh-body-'));
  let bodyFileCount = 0;
  const writeTempText = (text: string) => {
    bodyFileCount += 1;
    const bodyPath = path.join(bodyDirectory, `body-${bodyFileCount}`);
    writeFileSync(bodyPath, text, { mode: 0o600 });
    return bodyPath;
  };
  let end: RealGhEnd;
  try {
    end = await runRealGh(realGhPath, footedArgsOrOriginal(ghArgs, writeTempText));
  } finally {
    rmSync(bodyDirectory, { recursive: true, force: true });
  }
  if (end.signal !== null) process.kill(process.pid, end.signal);
  return end.exitCode;
}

export { runGhPostCli };
