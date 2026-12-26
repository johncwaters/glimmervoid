import os from 'node:os';
import path from 'node:path';

import { runCommandSafely } from '../../server/child-process-safe.ts';
import type { Machine } from '../../tests/helpers/machine-pair.ts';
import { waitFor } from '../../tests/helpers/wait-for.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const COMMAND_TIMEOUT_MS = 100_000;
const BOOT_DEADLINE_MS = 60_000;

interface ServiceUnit {
  restart(): Promise<void>;
  crash(): Promise<void>;
  stop(): Promise<void>;
}

async function runForUser(command: 'systemctl' | 'systemd-run', args: readonly string[]): Promise<string> {
  const outcome = await runCommandSafely(command, ['--user', ...args], { cwd: os.homedir(), env: process.env, timeoutMs: COMMAND_TIMEOUT_MS, maxBufferBytes: 65_536 });
  if (!outcome.ok) throw new Error(`${command} ${args[0]} failed: ${outcome.stderr.trim() || outcome.failureCode}`);
  return outcome.stdout.trim();
}

async function startServiceUnit({ folder, configPath, localPort }: Machine): Promise<ServiceUnit> {
  const unitName = `glimmervoid-restart-chaos-${process.pid}.service`;
  const serverEnvironment = {
    GLIMMERVOID_HOME: folder, GLIMMERVOID_CONFIG: configPath, GLIMMERVOID_TELEMETRY: '0', GLIMMERVOID_HEADLESS: '1',
    PATH: [path.join(folder, 'bin'), process.env.PATH].join(path.delimiter),
  };
  const inheritedNames = Object.keys(process.env).filter((name) => /^[A-Za-z_]\w*$/.test(name) && !(name in serverEnvironment));
  const mainPid = () => runForUser('systemctl', ['show', '--property=MainPID', '--value', unitName]);
  const isServing = () => fetch(`http://127.0.0.1:${localPort}/`).then(() => true, () => false);
  const waitForNewServer = async (previousPid: string): Promise<void> => {
    await waitFor(async () => !['0', previousPid].includes(await mainPid()) && isServing(), 'systemd runs a new server', BOOT_DEADLINE_MS);
  };
  await runForUser('systemd-run', [
    `--unit=${unitName}`, '--quiet', '--collect', '--property=Restart=on-failure', '--property=RestartSec=100ms', `--working-directory=${REPO_ROOT}`,
    ...inheritedNames.map((name) => `--setenv=${name}`), ...Object.entries(serverEnvironment).map(([name, value]) => `--setenv=${name}=${value}`),
    process.execPath, path.join(REPO_ROOT, 'server', 'index.ts'), '--no-open',
  ]);
  await waitForNewServer('0').catch(async (error: unknown) => {
    await runForUser('systemctl', ['stop', unitName]);
    throw error;
  });
  let isStopped = false;

  return {
    async restart() {
      const previousPid = await mainPid();
      await runForUser('systemctl', ['restart', unitName]);
      await waitForNewServer(previousPid);
    },
    async crash() {
      const previousPid = await mainPid();
      await runForUser('systemctl', ['kill', '--kill-whom=main', '--signal=SIGKILL', unitName]);
      await waitForNewServer(previousPid);
    },
    async stop() {
      if (isStopped) return;
      isStopped = true;
      await runForUser('systemctl', ['stop', unitName]);
    },
  };
}

export { startServiceUnit };
export type { ServiceUnit };
