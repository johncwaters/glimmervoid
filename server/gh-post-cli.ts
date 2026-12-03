import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from './child-process-safe.ts';
import { withAgentFooter } from './core/gh-footer-core.ts';

const STDIN_DESCRIPTOR = 0;

function exitCodeOfSignal(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 0);
}

function runRealGh(realGhPath: string, ghArgs: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(realGhPath, [...ghArgs], { stdio: 'inherit' });
    child.once('error', (error) => {
      console.error(`gh: could not start ${realGhPath}: ${error.message}`);
      resolve(127);
    });
    child.once('exit', (code, signal) => { resolve(signal === null ? (code ?? 1) : exitCodeOfSignal(signal)); });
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
  try {
    return await runRealGh(realGhPath, footedArgsOrOriginal(ghArgs, writeTempText));
  } finally {
    rmSync(bodyDirectory, { recursive: true, force: true });
  }
}

export { runGhPostCli };
