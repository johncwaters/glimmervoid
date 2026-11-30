import fs from 'node:fs/promises';
import path from 'node:path';

import { execFile, spawn } from '../child-process-safe.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { fnoxAgeEnvironment, fnoxConfigText, fnoxEnvironment, ageFileChangeFailureOf, fnoxReadArguments, fnoxRemoveArguments, fnoxSaveArguments, fnoxTestArguments, missingFromAgeFile, readOutcomeOf, testOutcomeOf } from './core/fnox-core.ts';
import type { FnoxRunResult, ReadOutcome, SaveFailure } from './core/fnox-core.ts';
import type { OnePasswordSource, SecretName, SecretSource, SecretSourceTestResult } from '../../shared/contracts/secrets.ts';

const FNOX_READ_TIMEOUT_MS = 120_000;
const FNOX_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const PRIVATE_FOLDER_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const STDIN_CONFIG_PATH = '/dev/stdin';
const UNCREATABLE_CONFIG_FOLDER = '/dev/null/fnox';

interface AgeFile {
  storePath: string;
  keyPath: string;
  ensureCreated(): Promise<void>;
  storedNames(): Promise<string[]>;
}

interface FnoxRunnerOptions {
  fnoxPath: string;
  runsRoot: string;
  ageFile: AgeFile;
  environment: NodeJS.ProcessEnv;
  readTimeoutMs?: number;
}

interface FnoxRunner {
  read(source: SecretSource, name: SecretName): Promise<ReadOutcome>;
  test(source: OnePasswordSource): Promise<SecretSourceTestResult>;
  saveToAgeFile(name: SecretName, value: string): Promise<SaveFailure | null>;
  removeFromAgeFile(name: SecretName): Promise<SaveFailure | null>;
}

interface FnoxLaunch {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText: string;
  isStdoutKept: boolean;
}

const isWindows = process.platform === 'win32';
const canReopenStdinAsConfig = process.platform === 'darwin';

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (isWindows) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => undefined);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function createFnoxRunner({ fnoxPath, runsRoot, ageFile, environment, readTimeoutMs = FNOX_READ_TIMEOUT_MS }: FnoxRunnerOptions): FnoxRunner {
  const queue = createSerialQueue();

  function runFnoxProcess({ args, cwd, env, stdinText, isStdoutKept }: FnoxLaunch): Promise<FnoxRunResult> {
    return new Promise((resolve) => {
      const child = spawn(fnoxPath, args, { cwd, env, detached: !isWindows, stdio: ['pipe', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let outputBytes = 0;
      let wasKilled = false;
      let failureCode: string | null = null;
      let isSettled = false;

      function settle(exitCode: number | null): void {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(deadline);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({ ok: exitCode === 0 && !wasKilled && failureCode === null, stdout, stderr, failureCode, wasKilled });
      }

      function stopTree(): void {
        wasKilled = true;
        killProcessTree(child.pid);
      }

      function collect(chunks: Buffer[]) {
        return (chunk: Buffer) => {
          outputBytes += chunk.length;
          if (outputBytes > FNOX_OUTPUT_LIMIT_BYTES) {
            failureCode = 'output-too-large';
            killProcessTree(child.pid);
            return;
          }
          chunks.push(chunk);
        };
      }

      const deadline = setTimeout(stopTree, readTimeoutMs);
      child.stdout?.on('data', isStdoutKept ? collect(stdoutChunks) : () => undefined);
      child.stderr?.on('data', collect(stderrChunks));
      child.stdin?.on('error', () => undefined);
      child.on('error', (error: NodeJS.ErrnoException) => {
        failureCode = error.code ?? 'spawn-failed';
        if (child.pid === undefined) settle(null);
      });
      child.on('close', (exitCode: number | null) => settle(exitCode));
      child.stdin?.end(stdinText);
    });
  }

  async function runWithConfigFile(configText: string, argumentsFor: (configPath: string) => string[], isStdoutKept: boolean): Promise<FnoxRunResult> {
    try {
      return await runInNewRunFolder(configText, argumentsFor, isStdoutKept);
    } catch (error) {
      const failureCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'ERUNFOLDER';
      const runFolderProblem = error instanceof Error ? error.message : String(error);
      return { ok: false, stdout: '', stderr: runFolderProblem, failureCode, wasKilled: false, runFolderProblem };
    }
  }

  async function runInNewRunFolder(configText: string, argumentsFor: (configPath: string) => string[], isStdoutKept: boolean): Promise<FnoxRunResult> {
    await fs.mkdir(runsRoot, { recursive: true, mode: PRIVATE_FOLDER_MODE });
    const runFolder = await fs.mkdtemp(path.join(runsRoot, 'run-'));
    try {
      await fs.chmod(runFolder, PRIVATE_FOLDER_MODE);
      const configPath = path.join(runFolder, 'fnox.toml');
      const emptyConfigFolder = path.join(runFolder, 'global');
      await fs.writeFile(configPath, configText, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
      await fs.mkdir(emptyConfigFolder, { mode: PRIVATE_FOLDER_MODE });
      return await runFnoxProcess({ args: argumentsFor(configPath), cwd: runFolder, env: fnoxEnvironment(environment, emptyConfigFolder), stdinText: '', isStdoutKept });
    } finally {
      await fs.rm(runFolder, { recursive: true, force: true });
    }
  }

  function runFnox(configText: string, argumentsFor: (configPath: string) => string[], isStdoutKept: boolean): Promise<FnoxRunResult> {
    if (!canReopenStdinAsConfig) return runWithConfigFile(configText, argumentsFor, isStdoutKept);
    return runFnoxProcess({ args: argumentsFor(STDIN_CONFIG_PATH), cwd: path.parse(runsRoot).root, env: fnoxEnvironment(environment, UNCREATABLE_CONFIG_FOLDER), stdinText: configText, isStdoutKept });
  }

  async function runAgainstAgeFile(args: string[], stdinText: string, isStdoutKept: boolean): Promise<FnoxRunResult> {
    if (!isWindows) return runFnoxProcess({ args, cwd: path.parse(runsRoot).root, env: fnoxAgeEnvironment(environment, UNCREATABLE_CONFIG_FOLDER, ageFile.keyPath), stdinText, isStdoutKept });
    await fs.mkdir(runsRoot, { recursive: true, mode: PRIVATE_FOLDER_MODE });
    const emptyConfigFolder = await fs.mkdtemp(path.join(runsRoot, 'global-'));
    try {
      return await runFnoxProcess({ args, cwd: emptyConfigFolder, env: fnoxAgeEnvironment(environment, emptyConfigFolder, ageFile.keyPath), stdinText, isStdoutKept });
    } finally {
      await fs.rm(emptyConfigFolder, { recursive: true, force: true });
    }
  }

  async function readFromAgeFile(source: SecretSource, name: SecretName): Promise<ReadOutcome> {
    const storeProblem = await fs.stat(ageFile.storePath).then(() => null, (error: NodeJS.ErrnoException) => error);
    if (storeProblem?.code === 'ENOENT') return { failure: missingFromAgeFile(name) };
    if (storeProblem !== null) return { failure: { kind: 'unavailable', message: `Glimmervoid could not open the age file to read ${name}`, detail: storeProblem.code ?? storeProblem.message } };
    const result = await runAgainstAgeFile(fnoxReadArguments(ageFile.storePath, name), '', true);
    return readOutcomeOf(result, source, name);
  }

  function read(source: SecretSource, name: SecretName): Promise<ReadOutcome> {
    if (source.manager === 'age') return queue.run(() => readFromAgeFile(source, name));
    return queue.run(async () => readOutcomeOf(await runFnox(fnoxConfigText(source, name), (configPath) => fnoxReadArguments(configPath, name), true), source, name));
  }

  function test(source: OnePasswordSource): Promise<SecretSourceTestResult> {
    return runFnox(fnoxConfigText(source, null), fnoxTestArguments, false).then((result) => testOutcomeOf(result, source));
  }

  async function saveCreatingAgeFile(name: SecretName, value: string): Promise<SaveFailure | null> {
    try {
      await ageFile.ensureCreated();
    } catch (error) {
      return { message: `Glimmervoid could not prepare the age file to save ${name}`, detail: error instanceof Error ? error.message : String(error) };
    }
    return ageFileChangeFailureOf(await runAgainstAgeFile(fnoxSaveArguments(ageFile.storePath, name), value, false), 'save', name);
  }

  function saveToAgeFile(name: SecretName, value: string): Promise<SaveFailure | null> {
    return queue.run(() => saveCreatingAgeFile(name, value));
  }

  async function removeStoredName(name: SecretName): Promise<SaveFailure | null> {
    const storedNames = await ageFile.storedNames().catch(() => [name]);
    if (!storedNames.includes(name)) return null;
    return ageFileChangeFailureOf(await runAgainstAgeFile(fnoxRemoveArguments(ageFile.storePath, name), '', false), 'remove', name);
  }

  function removeFromAgeFile(name: SecretName): Promise<SaveFailure | null> {
    return queue.run(() => removeStoredName(name));
  }

  return { read, test, saveToAgeFile, removeFromAgeFile };
}

export { createFnoxRunner };
