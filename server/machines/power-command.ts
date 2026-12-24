import os from 'node:os';

import { withoutGlimmervoidSecrets } from '../../session/core/spawn-env.ts';
import { killProcessTree, spawn } from '../child-process-safe.ts';
import type { PowerCommandEnd } from './core/machine-power-core.ts';

interface PowerCommand {
  ended: Promise<PowerCommandEnd>;
  isRunning(): boolean;
  kill(): void;
}

function errorCodeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown error';
}

function startPowerCommand([program, ...programArguments]: readonly string[], timeLimitMs: number): PowerCommand {
  let isRunning = true;
  let kill = (): void => {};
  const ended = new Promise<PowerCommandEnd>((resolve) => {
    const finish = (end: PowerCommandEnd): void => {
      isRunning = false;
      resolve(end);
    };
    try {
      const child = spawn(program, programArguments, { cwd: os.homedir(), env: withoutGlimmervoidSecrets(process.env), detached: process.platform !== 'win32', stdio: 'ignore' });
      const timeLimit = setTimeout(() => kill(), timeLimitMs);
      kill = () => {
        if (!isRunning) return;
        clearTimeout(timeLimit);
        try {
          killProcessTree(child.pid);
          isRunning = false;
        } catch (error) {
          console.warn(`[machines] a power command could not be stopped (${errorCodeOf(error)})`);
        }
        resolve({ kind: 'killed' });
      };
      child.once('error', (error) => {
        clearTimeout(timeLimit);
        finish({ kind: 'not-started', errorCode: errorCodeOf(error) });
      });
      child.once('exit', (exitCode, signal) => {
        clearTimeout(timeLimit);
        finish({ kind: 'exited', exitCode, signal });
      });
    } catch (error) {
      finish({ kind: 'not-started', errorCode: errorCodeOf(error) });
    }
  });
  return { ended, isRunning: () => isRunning, kill: () => kill() };
}

export { startPowerCommand };
export type { PowerCommand };
