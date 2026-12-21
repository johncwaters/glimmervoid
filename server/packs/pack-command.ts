import crypto from 'node:crypto';
import { runCommandSafely } from '../child-process-safe.ts';
import type { CommandRunOptions, CommandRunResult } from '../child-process-safe.ts';
import { withoutGlimmervoidSecrets } from '../../session/core/spawn-env.ts';
import type { PackCommandSettings } from './pack-settings.ts';
import { maskSecrets, maskSecretsInJson, packCommandRef } from './core/pack-core.ts';
import type { ScheduledPackJob } from './core/pack-core.ts';
import { PACK_DIR_PLACEHOLDER } from '../../shared/contracts/pack.ts';
import type { PackJob, PackOnDisk } from '../../shared/contracts/pack.ts';
import { PackStoreValue } from '../../shared/contracts/pack-bridge.ts';
import { JOB_OUTPUT_MAX_BYTES } from '../../shared/contracts/pack-engine.ts';
import { parseJsonOrNull } from '../core/json-core.ts';

const ERROR_MAX_CHARACTERS = 200;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

export type RunCommand = (command: string, args: string[], options: CommandRunOptions) => Promise<CommandRunResult>;

export const NO_COMMAND_SETTINGS: PackCommandSettings = { env: {}, secretValues: [], missingKeys: [], unreadable: null };

export function firstCharacters(text: string): string {
  return [...text.replace(CONTROL_CHARACTERS, ' ').trim()].slice(0, ERROR_MAX_CHARACTERS).join('');
}

type PackCommandRun = { run: CommandRunResult; timedOut: boolean; errorText: (text: string) => string };

export function createPackCommandRunner({ homeDir, baseEnv = () => process.env, runCommand = runCommandSafely }: {
  homeDir: string;
  baseEnv?: () => NodeJS.ProcessEnv;
  runCommand?: RunCommand;
}) {
  async function run(argv: readonly string[], { settings, extraEnv, timeoutMs, maxBufferBytes, input, signal }: {
    settings: PackCommandSettings;
    extraEnv: Readonly<Record<string, string>>;
    timeoutMs: number;
    maxBufferBytes: number;
    input?: string;
    signal?: AbortSignal;
  }): Promise<PackCommandRun | { emptyCommand: true }> {
    const [program, ...args] = argv;
    if (program === undefined) return { emptyCommand: true };
    const env = { ...withoutGlimmervoidSecrets(baseEnv()), ...settings.env, ...extraEnv };
    const startedAtMs = performance.now();
    const run = await runCommand(program, args, { cwd: homeDir, env, timeoutMs, maxBufferBytes, input, signal });
    return {
      run,
      timedOut: !run.ok && performance.now() - startedAtMs >= timeoutMs,
      errorText: (text) => firstCharacters(maskSecrets(text, settings.secretValues)),
    };
  }

  return { run };
}

export function packCommandWords(command: readonly string[], packDir: string): string[] {
  return command.map((word) => word.replaceAll(PACK_DIR_PLACEHOLDER, packDir));
}


export type PackRunOutcome = { ok: true; output: unknown } | { ok: false; error: string; isTimedOut: boolean; missingKeys: string[] };

export type PackJobRun = Extract<PackRunOutcome, { ok: false }> | { ok: true; output: unknown; sourceDigest: string };

function sourceDigestOf(pack: PackOnDisk, settings: PackCommandSettings): string {
  const plainValues = Object.entries(settings.env).filter(([, value]) => !settings.secretValues.includes(value)).sort(([left], [right]) => (left < right ? -1 : 1));
  return crypto.createHash('sha256').update(JSON.stringify([pack.fingerprint, plainValues])).digest('hex');
}

export function failedRun(error: string, details: { isTimedOut?: boolean; missingKeys?: string[] } = {}): Extract<PackRunOutcome, { ok: false }> {
  return { ok: false, error, isTimedOut: false, missingKeys: [], ...details };
}

export function createPackJobRunner({ homeDir, packInUse, commandSettings, saveOutput, log }: {
  homeDir: string;
  packInUse: (packName: string) => PackOnDisk | null;
  commandSettings: (pack: PackOnDisk, commandRef: string) => Promise<PackCommandSettings>;
  saveOutput: (packName: string, jobId: string, value: unknown) => Promise<{ ok: true } | { ok: false; error: string }>;
  log: { warn: (message: string) => void };
}) {
  const runner = createPackCommandRunner({ homeDir });

  async function runOnce(pack: PackOnDisk, job: PackJob, { input = null, signal }: { input?: unknown; signal?: AbortSignal } = {}): Promise<PackJobRun> {
    const settings = await commandSettings(pack, packCommandRef('job', job.id));
    if (settings.unreadable !== null) return failedRun(`did not run: ${settings.unreadable}`);
    if (settings.missingKeys.length > 0) return failedRun(`waits for its settings ${settings.missingKeys.join(', ')}`, { missingKeys: settings.missingKeys });
    const outcome = await runner.run(packCommandWords(job.command, pack.dir), {
      settings, extraEnv: { GLIMMERVOID_PACK_JOB_ID: job.id }, timeoutMs: job.timeoutSeconds * 1000, maxBufferBytes: JOB_OUTPUT_MAX_BYTES, input: `${JSON.stringify(input)}\n`, signal,
    });
    if ('emptyCommand' in outcome) return failedRun('has an empty command');
    if (outcome.timedOut) return failedRun(`timed out after ${job.timeoutSeconds}s`, { isTimedOut: true });
    if (!outcome.run.ok) return failedRun(`failed: ${outcome.errorText(outcome.run.stderr) || 'no error output'}`);
    const printed = PackStoreValue.safeParse(maskSecretsInJson(parseJsonOrNull(outcome.run.stdout), settings.secretValues));
    if (!printed.success || printed.data === null || printed.data === undefined) return failedRun('printed no JSON value on stdout');
    return { ok: true, output: printed.data, sourceDigest: sourceDigestOf(pack, settings) };
  }

  async function runJob(scheduled: ScheduledPackJob): Promise<PackJobRun | null> {
    const pack = packInUse(scheduled.pack);
    if (pack === null) return null;
    const warn = (text: string) => log.warn(`[packs] the scheduled run of job ${scheduled.job.label} in pack ${scheduled.pack} ${text}`);
    const outcome = await runOnce(pack, scheduled.job);
    if (!outcome.ok) {
      warn(outcome.error);
      return outcome;
    }
    const saved = await saveOutput(scheduled.pack, scheduled.job.id, outcome.output);
    if (!saved.ok) warn(`could not save its output: ${saved.error}`);
    return outcome;
  }

  return { runJob, runOnce };
}

export type PackJobRunner = ReturnType<typeof createPackJobRunner>;
