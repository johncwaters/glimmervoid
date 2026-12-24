
import cp from "node:child_process";
import type {
  ChildProcess,
  ExecException,
  ExecFileOptions,
  ExecFileOptionsWithStringEncoding,
  ExecFileSyncOptions,
  ExecFileSyncOptionsWithStringEncoding,
  ExecSyncOptions,
  ExecSyncOptionsWithStringEncoding,
  SpawnOptions,
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { commandCandidatesOnPath, commandWithShellResolvedNode, launchWithShellResolvedNode, NODE_NOT_ON_PATH_NAME, startsWithNode } from "./core/node-launch-core.ts";
import type { ProgramLaunch } from "./core/node-launch-core.ts";
import { canLaunchViaLauncher, connectProcessLauncher, execFileViaLauncher, spawnViaLauncher } from "./process-launcher/launcher-client.ts";

type ExecFileCallback = (
  error: ExecException | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

interface ExecFileResult {
  stdout: string;
  stderr: string;
}

type ExecFileFn = ((file: string, ...rest: unknown[]) => ChildProcess) & {
  [promisify.custom]: (file: string, ...rest: unknown[]) => Promise<ExecFileResult>;
};

let refusedNodePath: string | null = null;
type SyncExecObserver = <Result>(command: string, run: () => Result) => Result;
let syncExecObserver: SyncExecObserver | null = null;

const STOPPED_CHILD_KILL_GRACE_MS = 2_000;

function setSyncExecObserver(observer: SyncExecObserver | null): void {
  syncExecObserver = observer;
}

function refuseLaunchesOf(nodePath: string): void {
  refusedNodePath = nodePath;
}

function assertLaunchable(file: string): void {
  if (file !== refusedNodePath) return;
  throw new Error(`[launch] refused ${file}: launch through selfLaunch from server/runtime-paths.ts, because an upgrade deletes this path under the running server`);
}

const nodePathByPathCandidates = new Map<string, string>();

function isExecutableFile(candidate: string): boolean {
  const stats = fs.statSync(candidate, { throwIfNoEntry: false });
  if (!stats?.isFile()) return false;
  if (process.platform === "win32") return true;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function nodeOnPath(env: NodeJS.ProcessEnv): string {
  const candidates = commandCandidatesOnPath("node", env, process.platform);
  const cacheKey = candidates.join("\0");
  const knownNodePath = nodePathByPathCandidates.get(cacheKey);
  if (knownNodePath !== undefined && isExecutableFile(knownNodePath)) return knownNodePath;
  const foundNodePath = candidates.find(isExecutableFile);
  if (foundNodePath === undefined) return path.join(path.parse(process.execPath).root, NODE_NOT_ON_PATH_NAME);
  nodePathByPathCandidates.set(cacheKey, foundNodePath);
  return foundNodePath;
}

function environmentOf(options: { env?: unknown } | undefined): NodeJS.ProcessEnv {
  const env = options?.env;
  if (env && typeof env === "object") return env as NodeJS.ProcessEnv;
  return process.env;
}

function launchOf(file: string, args: readonly string[] | undefined, options: { env?: unknown } | undefined): ProgramLaunch {
  if (file === "node") return { file: nodeOnPath(environmentOf(options)), args };
  return launchWithShellResolvedNode({ file, args });
}

function shellCommandOf(command: string): string {
  if (!startsWithNode(command)) return command;
  return commandWithShellResolvedNode(command, process.platform === "win32" ? "/c" : "-c");
}

function hide(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== 'object') return { windowsHide: true };
  return { ...options, windowsHide: true };
}

function split(rest: unknown[]): {
  args: string[] | undefined;
  options: Record<string, unknown> | undefined;
  callback: ExecFileCallback | undefined;
} {
  let args: string[] | undefined;
  let options: Record<string, unknown> | undefined;
  let callback: ExecFileCallback | undefined;
  for (const v of rest) {
    if (Array.isArray(v) && !v.every((entry) => typeof entry === 'string')) throw new TypeError('command arguments must all be strings');
    if (Array.isArray(v)) args = v;
    if (typeof v === "function") callback = v as ExecFileCallback;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      options = v as Record<string, unknown>;
    }
  }
  return { args, options, callback };
}

const execFile: ExecFileFn = Object.assign(
  function execFile(file: string, ...rest: unknown[]): ChildProcess {
    assertLaunchable(file);
    const { args, options, callback } = split(rest);
    const execOptions = hide(options) as ExecFileOptions;
    const launch = launchOf(file, args, options);
    if (canLaunchViaLauncher(execOptions as Record<string, unknown>)) return execFileViaLauncher(launch.file, launch.args ?? [], execOptions as Record<string, unknown>, null, callback);
    return cp.execFile(launch.file, launch.args, execOptions, callback);
  },
  {
    [promisify.custom]: (file: string, ...rest: unknown[]) => new Promise<ExecFileResult>((resolve, reject) => {
      assertLaunchable(file);
      const { args, options } = split(rest);
      const { input, ...commandOptions } = options ?? {};
      const execOptions = hide(commandOptions) as ExecFileOptionsWithStringEncoding;
      let child: ChildProcess;
      const callback = (err: ExecException | null, stdout: string, stderr: string) => {
        if (err) {
          const failure = err as ExecException & { stdout?: string; stderr?: string };
          failure.stdout = stdout;
          failure.stderr = stderr;
          return rejectOnceExited(child, () => reject(failure));
        }
        resolve({ stdout, stderr });
      };
      const launch = launchOf(file, args, commandOptions);
      if (canLaunchViaLauncher(execOptions as Record<string, unknown>)) {
        child = execFileViaLauncher(launch.file, launch.args ?? [], execOptions as Record<string, unknown>, typeof input === 'string' ? input : null, callback as ExecFileCallback);
        killIfStopIgnored(child, execOptions.timeout, execOptions.signal);
        return;
      }
      child = cp.execFile(launch.file, launch.args, execOptions, callback);
      killIfStopIgnored(child, execOptions.timeout, execOptions.signal);
      if (typeof input !== 'string') return;
      if (!child.stdin) return reject(new Error('execFile stdin unavailable'));
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE') return;
        reject(error);
      });
      child.stdin.end(input);
    }),
  },
);

function rejectOnceExited(child: ChildProcess, rejectFailure: () => void): void {
  const isStillRunning = child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  if (isStillRunning) {
    child.once('exit', rejectFailure);
    return;
  }
  rejectFailure();
}

function killIfStopIgnored(child: ChildProcess, timeoutMs: number | undefined, signal: AbortSignal | undefined): void {
  const pendingTimers: NodeJS.Timeout[] = [];
  const scheduleForcedKill = () => {
    const forcedKillTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGKILL');
    }, STOPPED_CHILD_KILL_GRACE_MS);
    forcedKillTimer.unref();
    pendingTimers.push(forcedKillTimer);
  };
  if (timeoutMs) {
    const timeoutTimer = setTimeout(scheduleForcedKill, timeoutMs);
    timeoutTimer.unref();
    pendingTimers.push(timeoutTimer);
  }
  signal?.addEventListener('abort', scheduleForcedKill, { once: true });
  child.once('exit', () => {
    for (const timer of pendingTimers) clearTimeout(timer);
    signal?.removeEventListener('abort', scheduleForcedKill);
  });
}

function execFileSync(file: string, options: ExecFileSyncOptionsWithStringEncoding): string;
function execFileSync(file: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding): string;
function execFileSync(file: string, options?: ExecFileSyncOptions): string | Buffer;
function execFileSync(file: string, args: readonly string[], options?: ExecFileSyncOptions): string | Buffer;
function execFileSync(file: string, ...rest: unknown[]): string | Buffer {
  assertLaunchable(file);
  const { args, options } = split(rest);
  const execOptions = hide(options) as ExecFileSyncOptions;
  const launch = launchOf(file, args, options);
  const run = () => (launch.args ? cp.execFileSync(launch.file, launch.args, execOptions) : cp.execFileSync(launch.file, execOptions));
  if (syncExecObserver !== null) return syncExecObserver(launch.file, run);
  return run();
}

function execSync(command: string, options: ExecSyncOptionsWithStringEncoding): string;
function execSync(command: string, options?: ExecSyncOptions): string | Buffer;
function execSync(command: string, options?: ExecSyncOptions): string | Buffer {
  return cp.execSync(shellCommandOf(command), hide(options) as ExecSyncOptions);
}

function spawn(file: string, ...rest: unknown[]): ChildProcess {
  assertLaunchable(file);
  const { args, options } = split(rest);
  const { isShortLived, ...directOptions } = options ?? {};
  const spawnOptions = hide(directOptions) as SpawnOptions;
  const launch = launchOf(file, args, options);
  if (isShortLived === true && canLaunchViaLauncher(spawnOptions as Record<string, unknown>)) return spawnViaLauncher(launch.file, launch.args ?? [], spawnOptions as Record<string, unknown>);
  if (launch.args) return cp.spawn(launch.file, launch.args, spawnOptions);
  return cp.spawn(launch.file, spawnOptions);
}

const execFileAsync = promisify(execFile);

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

function startProcessLauncher(launchArgv: readonly string[]): void {
  if (process.platform !== "linux") return;
  const [launcherFile, ...launcherArguments] = launchArgv;
  if (!launcherFile) return;
  connectProcessLauncher(() => cp.spawn(launcherFile, launcherArguments, { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true }));
}

interface CommandRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferBytes: number;
  input?: string;
  signal?: AbortSignal;
}

interface CommandRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failureCode: string | null;
  signal: string | null;
  wasKilled: boolean;
}

async function runCommandSafely(command: string, args: string[], { cwd, env, timeoutMs, maxBufferBytes, input, signal }: CommandRunOptions): Promise<CommandRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { cwd, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: maxBufferBytes, ...(input === undefined ? {} : { input }), ...(signal ? { signal } : {}) });
    return { ok: true, stdout, stderr, exitCode: 0, failureCode: null, signal: null, wasKilled: false };
  } catch (error) {
    const failure = (error ?? {}) as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown; signal?: unknown; killed?: unknown };
    return {
      ok: false,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr || failure.message || ""),
      exitCode: typeof failure.code === "number" ? failure.code : null,
      failureCode: typeof failure.code === "string" ? failure.code : null,
      signal: typeof failure.signal === "string" ? failure.signal : null,
      wasKilled: failure.killed === true,
    };
  }
}

export { assertLaunchable, execFile, execFileAsync, execFileSync, execSync, killProcessTree, refuseLaunchesOf, runCommandSafely, setSyncExecObserver, spawn, startProcessLauncher, hide };
export type { CommandRunOptions, CommandRunResult };
