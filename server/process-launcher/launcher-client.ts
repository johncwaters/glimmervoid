import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess, ExecException } from 'node:child_process';
import { LauncherReply, LaunchOptions, PROCESS_LAUNCHER_PROTOCOL_VERSION } from '../../shared/contracts/process-launcher.ts';
import type { LaunchFailure, LauncherRequest } from '../../shared/contracts/process-launcher.ts';

type ExecFileCallback = (error: ExecException | null, stdout: string | Buffer, stderr: string | Buffer) => void;
type LauncherState = 'stopped' | 'starting' | 'ready' | 'backingOff';

interface LaunchedChild {
  child: ChildProcess;
  emitter: EventEmitter & { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null; killed: boolean };
  stdout: PassThrough | null;
  stderr: PassThrough | null;
  stdin: Writable | null;
  isDetached: boolean;
  stopWatchingAbort: () => void;
  finishExec: ((reply: Extract<LauncherReply, { type: 'exec-done' }>) => void) | null;
}

const LAUNCHER_READY_DEADLINE_MS = 10_000;
const FIRST_RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;
const LAUNCHER_EXITED_MESSAGE = 'the process launcher exited before the command finished';
const OPTION_KEYS_HANDLED_HERE = new Set(['signal', 'input', 'isShortLived']);

let launcherState: LauncherState = 'stopped';
let launcherProcess: ChildProcess | null = null;
let startLauncherProcess: (() => ChildProcess) | null = null;
let restartDelayMs = FIRST_RESTART_DELAY_MS;
let hasRetiredLauncher = false;
let nextLaunchNumber = 0;
const launchedById = new Map<string, LaunchedChild>();

function isProcessLauncherReady(): boolean {
  return launcherState === 'ready' && launcherProcess?.connected === true;
}

function connectProcessLauncher(startProcess: () => ChildProcess): void {
  if (startLauncherProcess) return;
  startLauncherProcess = startProcess;
  startLauncher();
}

function startLauncher(): void {
  if (!startLauncherProcess) return;
  launcherState = 'starting';
  const startedAtMs = performance.now();
  let startedProcess: ChildProcess;
  try {
    startedProcess = startLauncherProcess();
  } catch (error) {
    console.warn(`[launcher] could not start: ${error instanceof Error ? error.message : String(error)}; commands start directly`);
    scheduleRestart();
    return;
  }
  launcherProcess = startedProcess;
  const readyTimer = setTimeout(() => {
    console.warn(`[launcher] not ready after ${LAUNCHER_READY_DEADLINE_MS} ms; commands start directly`);
    startedProcess.kill('SIGKILL');
  }, LAUNCHER_READY_DEADLINE_MS);
  readyTimer.unref();
  startedProcess.stderr?.setEncoding('utf8');
  startedProcess.stderr?.on('data', (text: string) => {
    for (const line of text.split('\n')) if (line.trim()) console.warn(`[launcher] ${line}`);
  });
  startedProcess.on('message', (message: unknown) => {
    const parsedReply = LauncherReply.safeParse(message);
    if (!parsedReply.success) return;
    if (parsedReply.data.type !== 'ready') return routeReply(parsedReply.data);
    clearTimeout(readyTimer);
    if (parsedReply.data.protocolVersion !== PROCESS_LAUNCHER_PROTOCOL_VERSION) {
      console.warn(`[launcher] speaks protocol ${parsedReply.data.protocolVersion}, this server speaks ${PROCESS_LAUNCHER_PROTOCOL_VERSION}; commands start directly until the server restarts`);
      hasRetiredLauncher = true;
      startedProcess.kill('SIGKILL');
      return;
    }
    launcherState = 'ready';
    restartDelayMs = FIRST_RESTART_DELAY_MS;
    console.log(`[launcher] ready in ${Math.round(performance.now() - startedAtMs)} ms, pid ${startedProcess.pid}`);
  });
  startedProcess.on('error', (error) => console.warn(`[launcher] ${error.message}`));
  startedProcess.once('close', (code, signal) => {
    clearTimeout(readyTimer);
    if (launcherProcess !== startedProcess) return;
    launcherProcess = null;
    console.warn(`[launcher] exited (code ${code}, signal ${signal}); ${launchedById.size} commands lost, commands start directly until it restarts in ${restartDelayMs} ms`);
    failEveryLaunch();
    scheduleRestart();
  });
  startedProcess.unref();
  startedProcess.channel?.unref();
}

function scheduleRestart(): void {
  launcherState = hasRetiredLauncher ? 'stopped' : 'backingOff';
  if (hasRetiredLauncher) return;
  const restartTimer = setTimeout(startLauncher, restartDelayMs);
  restartTimer.unref();
  restartDelayMs = Math.min(restartDelayMs * 2, MAX_RESTART_DELAY_MS);
}

function failEveryLaunch(): void {
  const lostLaunches = [...launchedById.entries()];
  launchedById.clear();
  for (const [launchId, launched] of lostLaunches) {
    launched.stopWatchingAbort();
    killOrphanedChild(launched);
    routeExit(launched, null, 'SIGKILL');
    if (launched.finishExec) {
      launched.finishExec({ type: 'exec-done', launchId, failure: { message: LAUNCHER_EXITED_MESSAGE, name: 'Error', signal: 'SIGKILL', killed: true }, stdout: '', stderr: '' });
      continue;
    }
    launched.stdout?.end();
    launched.stderr?.end();
    launched.emitter.emit('close', null, 'SIGKILL');
  }
}

function killOrphanedChild(launched: LaunchedChild): void {
  const orphanPid = launched.emitter.pid;
  if (orphanPid === undefined || launched.emitter.exitCode !== null || launched.emitter.signalCode !== null) return;
  try {
    process.kill(launched.isDetached ? -orphanPid : orphanPid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.warn(`[launcher] could not stop orphaned pid ${orphanPid}: ${(error as Error).message}`);
  }
}

function forgetLaunch(launchId: string): void {
  launchedById.get(launchId)?.stopWatchingAbort();
  launchedById.delete(launchId);
}

function send(request: LauncherRequest): void {
  if (!launcherProcess?.connected) return;
  launcherProcess.send(request, (error) => {
    if (error) console.warn(`[launcher] send failed: ${error.message}`);
  });
}

function toLaunchOptions(options: Record<string, unknown> | undefined): LaunchOptions | null {
  const launchOptions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options ?? {})) {
    if (value === undefined || OPTION_KEYS_HANDLED_HERE.has(key)) continue;
    if (key === 'encoding' && value === null) continue;
    launchOptions[key] = value;
  }
  launchOptions.env = definedEnv(launchOptions.env as NodeJS.ProcessEnv | undefined ?? process.env);
  launchOptions.cwd ??= process.cwd();
  const parsedOptions = LaunchOptions.safeParse(launchOptions);
  return parsedOptions.success ? parsedOptions.data : null;
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const definedValuesByName: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string') definedValuesByName[name] = value;
  return definedValuesByName;
}

function canLaunchViaLauncher(options: Record<string, unknown> | undefined): boolean {
  return isProcessLauncherReady() && toLaunchOptions(options) !== null;
}

function newLaunched(launchId: string, hasStdin: boolean, outputStreamNames: ReadonlyArray<'stdout' | 'stderr'>, signal: AbortSignal | undefined, isDetached: boolean): LaunchedChild {
  const emitter = Object.assign(new EventEmitter(), { pid: undefined as number | undefined, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null, killed: false });
  const stdout = outputStreamNames.includes('stdout') ? new PassThrough() : null;
  const stderr = outputStreamNames.includes('stderr') ? new PassThrough() : null;
  const stdin = hasStdin ? new Writable({
    write(chunk: Buffer | string, encoding, done) {
      send({ type: 'stdin', launchId, chunk: Buffer.from(chunk as string, typeof chunk === 'string' ? encoding : undefined).toString('base64') });
      done();
    },
    final(done) {
      send({ type: 'stdin-end', launchId });
      done();
    },
  }) : null;
  const kill = (killSignal: NodeJS.Signals | number = 'SIGTERM') => {
    if (emitter.exitCode !== null || emitter.signalCode !== null) return false;
    emitter.killed = true;
    send({ type: 'signal', launchId, signal: killSignal });
    return true;
  };
  const childProcessFields: Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'stdio' | 'kill' | 'ref' | 'unref' | 'connected' | 'disconnect' | 'spawnargs' | 'spawnfile'> = {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, undefined, undefined],
    kill,
    ref: () => {},
    unref: () => {},
    connected: false,
    disconnect: () => {},
    spawnargs: [] as string[],
    spawnfile: '',
  };
  const child = Object.assign(emitter, childProcessFields) as ChildProcess;
  const killOnAbort = () => kill();
  signal?.addEventListener('abort', killOnAbort, { once: true });
  const stopWatchingAbort = () => signal?.removeEventListener('abort', killOnAbort);
  return { child, emitter, stdout, stderr, stdin, isDetached, stopWatchingAbort, finishExec: null };
}

function routeExit(launched: LaunchedChild, code: number | null, signal: string | null): void {
  if (launched.emitter.exitCode !== null || launched.emitter.signalCode !== null) return;
  launched.emitter.exitCode = code;
  launched.emitter.signalCode = signal as NodeJS.Signals | null;
  launched.emitter.emit('exit', code, signal);
}

function errorOf(failure: LaunchFailure): ExecException {
  const error = new Error(failure.message) as ExecException;
  error.name = failure.name;
  for (const [field, value] of Object.entries(failure)) {
    if (field === 'message' || field === 'name' || value === undefined) continue;
    Reflect.set(error, field, value);
  }
  return error;
}

function routeReply(reply: Exclude<LauncherReply, { type: 'ready' }>): void {
  const launched = launchedById.get(reply.launchId);
  if (!launched) return;
  switch (reply.type) {
    case 'spawned':
      launched.emitter.pid = reply.pid ?? undefined;
      if (reply.pid !== null) launched.emitter.emit('spawn');
      return;
    case 'exit':
      routeExit(launched, reply.code, reply.signal);
      return;
    case 'output':
      (reply.streamName === 'stdout' ? launched.stdout : launched.stderr)?.write(Buffer.from(reply.chunk, 'base64'));
      return;
    case 'output-end':
      (reply.streamName === 'stdout' ? launched.stdout : launched.stderr)?.end();
      return;
    case 'stdin-error':
      launched.stdin?.destroy(errorOf(reply.failure));
      return;
    case 'spawn-error':
      if (launched.finishExec) {
        forgetLaunch(reply.launchId);
        launched.finishExec({ type: 'exec-done', launchId: reply.launchId, failure: reply.failure, stdout: '', stderr: '' });
        return;
      }
      launched.emitter.emit('error', errorOf(reply.failure));
      return;
    case 'close':
      forgetLaunch(reply.launchId);
      launched.emitter.emit('close', reply.code, reply.signal);
      return;
    case 'exec-done':
      forgetLaunch(reply.launchId);
      launched.finishExec?.(reply);
  }
}

function nextLaunchId(): string {
  nextLaunchNumber += 1;
  return String(nextLaunchNumber);
}

function decodeOutput(base64Output: string, encoding: unknown): string | Buffer {
  const output = Buffer.from(base64Output, 'base64');
  if (encoding === 'buffer' || encoding === null) return output;
  return output.toString(typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
}

function abortErrorOf(signal: AbortSignal): ExecException {
  const abortError = new Error('The operation was aborted', { cause: signal.reason }) as ExecException;
  abortError.name = 'AbortError';
  Reflect.set(abortError, 'code', 'ABORT_ERR');
  return abortError;
}

function execFileViaLauncher(file: string, args: readonly string[], options: Record<string, unknown> | undefined, input: string | null, callback: ExecFileCallback | undefined): ChildProcess {
  const launchId = nextLaunchId();
  const signal = options?.signal as AbortSignal | undefined;
  const launched = newLaunched(launchId, false, [], signal, options?.detached === true);
  launched.finishExec = (reply) => {
    const stdout = decodeOutput(reply.stdout, options?.encoding);
    const stderr = decodeOutput(reply.stderr, options?.encoding);
    if (!reply.failure) return callback?.(null, stdout, stderr);
    const failure = signal?.aborted ? abortErrorOf(signal) : errorOf(reply.failure);
    callback?.(failure, stdout, stderr);
  };
  launchedById.set(launchId, launched);
  send({ type: 'exec', launchId, file, args: [...args], options: toLaunchOptions(options) as LaunchOptions, input });
  if (signal?.aborted) launched.child.kill();
  return launched.child;
}

function spawnViaLauncher(file: string, args: readonly string[], options: Record<string, unknown> | undefined): ChildProcess {
  const launchId = nextLaunchId();
  const launchOptions = toLaunchOptions(options) as LaunchOptions;
  const stdioSlots = typeof launchOptions.stdio === 'string' || launchOptions.stdio === undefined ? Array(3).fill(launchOptions.stdio ?? 'pipe') : launchOptions.stdio;
  const isPiped = (slotIndex: number) => (stdioSlots[slotIndex] ?? 'pipe') === 'pipe';
  const outputStreamNames = (['stdout', 'stderr'] as const).filter((_, outputIndex) => isPiped(outputIndex + 1));
  const launched = newLaunched(launchId, isPiped(0), outputStreamNames, options?.signal as AbortSignal | undefined, launchOptions.detached === true);
  launchedById.set(launchId, launched);
  send({ type: 'spawn', launchId, file, args: [...args], options: launchOptions });
  return launched.child;
}

export { canLaunchViaLauncher, connectProcessLauncher, execFileViaLauncher, isProcessLauncherReady, spawnViaLauncher };
