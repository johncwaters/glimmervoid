import os from 'node:os';
import { recoverHandoff } from '../scripts/recover-handoff.mjs';
import { glimmervoidHomeDir } from './core/config-path-core.ts';
import { formatNodePtyBootRefusal } from './core/node-pty-preflight-core.ts';
import { acquireHomeLockAsync, isHomeLockRefusal, registerBootHomeLock } from './home-lock.ts';
import { probeNodePty } from './node-pty-preflight.ts';
import { startProcessLauncher } from './child-process-safe.ts';
import { packageRoot, selfLaunch } from './runtime-paths.ts';
import { teeProcessOutputToServerLog } from './server-log-file.ts';
import { keepProfilerNodeOptionsFromChildren } from './boot-node-options.ts';

keepProfilerNodeOptionsFromChildren();
await startProfilerIfAsked(process.env.GLIMMERVOID_PYROSCOPE_URL);

const bootHomeDir = glimmervoidHomeDir(os.homedir(), process.env);
let bootHomeLock: Awaited<ReturnType<typeof acquireHomeLockAsync>>;
try {
  bootHomeLock = await acquireHomeLockAsync({ homeDir: bootHomeDir, port: null, env: process.env });
} catch (error) {
  if (isHomeLockRefusal(error)) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
registerBootHomeLock(bootHomeDir, bootHomeLock);

teeProcessOutputToServerLog();
startProcessLauncher(selfLaunch('process-launcher'));
recoverHandoff(packageRoot);

const nodePty = await probeNodePty();
if (!nodePty.ok) {
  bootHomeLock.release();
  const { detectInstallFlavor } = await import('./update-check.ts');
  console.error(formatNodePtyBootRefusal({
    platform: process.platform,
    packageDir: nodePty.packageDir,
    reason: nodePty.reason,
    flavor: detectInstallFlavor(packageRoot).flavor,
  }));
  process.exit(1);
}

if (process.env.GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS !== '1') {
  const { BUILT_IN_AGENTS } = await import('../session/adapters/index.ts');
  const { widenedPathText } = await import('./install-path.ts');
  process.env.PATH = await widenedPathText(BUILT_IN_AGENTS.map(({ adapter }) => adapter.commandName));
}

await import('./main.ts');

async function startProfilerIfAsked(serverAddress: string | undefined): Promise<void> {
  if (!serverAddress) return;
  try {
    const { startProfiler } = await import('./profiler.ts');
    startProfiler(serverAddress);
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    console.error(`[profiler] GLIMMERVOID_PYROSCOPE_URL is set but the profiler did not load, so nothing is profiled; a binary needs node scripts/build.mjs --binary --profiling (${reason})`);
  }
}
