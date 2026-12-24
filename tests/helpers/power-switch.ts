import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from './machine-pair.ts';
import type { Machine } from './machine-pair.ts';
import { waitFor } from './wait-for.ts';

const POWER_SWITCH = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { desktopFolder, configPath, repoRoot } = JSON.parse(fs.readFileSync(path.join(__dirname, 'power-switch.json'), 'utf8'));
const pidPath = path.join(__dirname, 'started.pid');
const note = (text) => fs.appendFileSync(path.join(__dirname, 'power.log'), text + '\\n');
const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const steps = {
  idles: () => setTimeout(() => {}, 2000),
  'sleep-when-repaired': () => (fs.existsSync(path.join(__dirname, 'repaired')) ? steps.sleep() : process.exit(3)),
  exits: () => process.exit(3),
  hangs: () => { fs.writeFileSync(path.join(__dirname, 'hanging.pid'), String(process.pid)); setInterval(() => {}, 1000); },
  wake: () => {
    const env = { ...process.env, GLIMMERVOID_HOME: desktopFolder, GLIMMERVOID_CONFIG: configPath, GLIMMERVOID_TELEMETRY: '0', GLIMMERVOID_HEADLESS: '1', PATH: path.join(desktopFolder, 'bin') + path.delimiter + process.env.PATH };
    delete env.NODE_TEST_CONTEXT;
    const server = spawn(process.execPath, [path.join(repoRoot, 'server', 'index.ts'), '--no-open'], { cwd: repoRoot, env, detached: true, stdio: 'ignore' });
    fs.writeFileSync(pidPath, String(server.pid));
    server.unref();
  },
  sleep: () => {
    const pid = Number(fs.readFileSync(pidPath, 'utf8'));
    process.kill(pid, 'SIGTERM');
    const timer = setInterval(() => {
      if (isRunning(pid)) return;
      clearInterval(timer);
      note('sleep-done');
    }, 50);
  },
};
note(process.argv[2]);
steps[process.argv[2]]();
`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function installPowerSwitch(home: Machine, desktop: Machine, secretArgument: string) {
  const folder = fs.mkdtempSync(path.join(home.folder, 'power-'));
  const scriptPath = path.join(folder, 'power-switch.cjs');
  fs.writeFileSync(scriptPath, POWER_SWITCH);
  fs.writeFileSync(path.join(folder, 'power-switch.json'), JSON.stringify({ desktopFolder: desktop.folder, configPath: desktop.configPath, repoRoot: REPO_ROOT }));
  const commandOf = (step: string): string[] => ['node', scriptPath, step, secretArgument];
  const pidIn = (fileName: string): number | null => (fs.existsSync(path.join(folder, fileName)) ? Number(fs.readFileSync(path.join(folder, fileName), 'utf8')) : null);

  return {
    commandOf,
    repairSleep: (): void => { fs.writeFileSync(path.join(folder, 'repaired'), ''); },
    brokenCommands: {
      exits: commandOf('exits'),
      hangs: commandOf('hangs'),
      isHanging: (): boolean => { const pid = pidIn('hanging.pid'); return pid !== null && isRunning(pid); },
    },
    ranCommands: (): string[] => (pidIn('power.log') === null ? [] : fs.readFileSync(path.join(folder, 'power.log'), 'utf8').trim().split('\n')),
    stopStarted: async (): Promise<void> => {
      const pid = pidIn('started.pid');
      if (pid === null || !isRunning(pid)) return;
      process.kill(pid, 'SIGTERM');
      await waitFor(() => !isRunning(pid), 'the started desktop stopped', 30_000);
    },
  };
}

export { installPowerSwitch };
