import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileAsync, spawn } from '../server/child-process-safe.ts';
import { connectProcessLauncher, isProcessLauncherReady } from '../server/process-launcher/launcher-client.ts';

const NODE = process.execPath;
const RUNS_AS_LAUNCHER = process.env.GLIMMERVOID_TEST_RUNS_AS_LAUNCHER === '1';
if (RUNS_AS_LAUNCHER) await import('../session/process-launcher.ts');
const ECHO_STDIN = 'process.stdin.pipe(process.stdout)';

function outcomeOf(run: () => Promise<{ stdout: unknown; stderr: unknown }>) {
  return run().then(
    ({ stdout, stderr }) => ({ ok: true, stdout: String(stdout), stderr: String(stderr) }),
    (error: Record<string, unknown>) => ({ ok: false, name: error.name, code: error.code, signal: error.signal, killed: error.killed, stdout: error.stdout, stderr: error.stderr }),
  );
}

function echoThroughSpawn(): Promise<{ output: string; code: number | null; hasPidAtSpawn: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(NODE, ['-e', ECHO_STDIN], { stdio: ['pipe', 'pipe', 'ignore'], isShortLived: true });
    let output = '';
    let hasPidAtSpawn = false;
    child.once('spawn', () => { hasPidAtSpawn = typeof child.pid === 'number'; });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => { output += text; });
    child.on('close', (code: number | null) => resolve({ output, code, hasPidAtSpawn }));
    child.stdin?.end('through stdin');
  });
}

async function launchOutcomes() {
  const abortController = new AbortController();
  setTimeout(() => abortController.abort(), 300);
  return {
    exitCode: await outcomeOf(() => execFileAsync(NODE, ['-e', 'console.log("out"); console.error("err"); process.exit(3)'], { encoding: 'utf8' })),
    missing: await outcomeOf(() => execFileAsync('no-such-program-for-launcher-test', [], { encoding: 'utf8' })),
    timeout: await outcomeOf(() => execFileAsync(NODE, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 300, encoding: 'utf8' })),
    maxBuffer: await outcomeOf(() => execFileAsync(NODE, ['-e', 'process.stdout.write("x".repeat(5000))'], { maxBuffer: 100, encoding: 'utf8' })),
    input: await outcomeOf(() => execFileAsync(NODE, ['-e', ECHO_STDIN], { input: 'piped input', encoding: 'utf8' })),
    abort: await outcomeOf(() => execFileAsync(NODE, ['-e', 'setTimeout(() => {}, 5000)'], { signal: abortController.signal, encoding: 'utf8' })),
    spawnedEcho: await echoThroughSpawn(),
  };
}

async function waitUntil(isDone: () => boolean): Promise<void> {
  const deadlineMs = Date.now() + 10_000;
  while (!isDone()) {
    if (Date.now() > deadlineMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

if (!RUNS_AS_LAUNCHER) test('a command run through the process launcher settles exactly as one started directly, and falls back to direct once the launcher dies', async () => {
  const directOutcomes = await launchOutcomes();
  let launcherPid: number | undefined;
  connectProcessLauncher(() => {
    const launcher = spawn(NODE, [import.meta.filename], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, GLIMMERVOID_TEST_RUNS_AS_LAUNCHER: '1' } });
    launcherPid = launcher.pid;
    return launcher;
  });
  await waitUntil(isProcessLauncherReady);

  assert.deepEqual(await launchOutcomes(), directOutcomes);

  process.kill(launcherPid as number, 'SIGKILL');
  await waitUntil(() => !isProcessLauncherReady());
  assert.deepEqual(await outcomeOf(() => execFileAsync(NODE, ['-e', 'console.log("fallback")'], { encoding: 'utf8' })), { ok: true, stdout: 'fallback\n', stderr: '' });
});
