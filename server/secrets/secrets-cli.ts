import os from 'node:os';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { buildAgentSpawnCommand } from '../../session/core/spawn-command.ts';
import { AgentSecretsRequest, AgentSecretsEnvReply } from '../../shared/contracts/secrets.ts';
import { AgentRefusal } from '../../shared/contracts/session.ts';
import { spawn } from '../child-process-safe.ts';
import type { ParsedCommand } from '../core/cli-spec-core.ts';
import { buildAllowlistedChildEnv } from '../git/core/git-invocation-core.ts';
import { createOutputMask } from './output-mask.ts';
import { commandValueProblem } from './core/secrets-command-core.ts';
import { needExitCode } from './core/secrets-broker-core.ts';

const COMMAND_PROBLEM = {
  pending: 'waiting for a secret request in this session. Retry after approval.',
  denied: 'a requested key is denied for this project',
  'no-source': 'choose a vault in Settings > Vault and retry',
  failed: 'not all keys are available. Run glimmervoid need --wait <names> first and check the vault',
};

function exitCodeOfSignal(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 0);
}

function isClosedPipeError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

async function pipeMasked(source: Readable | null, destination: NodeJS.WriteStream, values: readonly string[]): Promise<void> {
  if (!source) return;
  const mask = createOutputMask(values);
  try {
    await pipeline(source, async function* (chunks: AsyncIterable<unknown>) {
      for await (const chunk of chunks) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected bytes from the command');
        yield mask.write(chunk);
      }
      yield mask.end();
    }, destination, { end: false });
  } catch (error) {
    if (!isClosedPipeError(error)) throw error;
    source.destroy();
  }
}

async function runWithEnvironment(command: string, commandArguments: readonly string[], env: NodeJS.ProcessEnv, values: readonly string[], isBinary: boolean): Promise<number> {
  const launch = buildAgentSpawnCommand({ name: command, platform: process.platform, resolved: null, argGroups: [[...commandArguments]] });
  const child = spawn(launch.file, launch.args, {
    stdio: ['inherit', isBinary || process.stdout.isTTY ? 'inherit' : 'pipe', process.stderr.isTTY ? 'inherit' : 'pipe'],
    env,
  });
  const waitForChild = () => {};
  const forwardTerminate = () => { child.kill('SIGTERM'); };
  const groupSignals: NodeJS.Signals[] = ['SIGINT', 'SIGHUP'];
  for (const signal of groupSignals) process.on(signal, waitForChild);
  process.on('SIGTERM', forwardTerminate);
  try {
    const completed = new Promise<number>((resolve) => {
      child.once('error', (error) => {
        console.error(`glimmervoid secrets run: could not start ${command}: ${error.message}`);
        resolve(127);
      });
      child.once('close', (code, signal) => resolve(signal === null ? (code ?? 1) : exitCodeOfSignal(signal)));
    });
    const [status] = await Promise.all([completed, pipeMasked(child.stdout, process.stdout, values), pipeMasked(child.stderr, process.stderr, values)]);
    return status;
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  } finally {
    for (const signal of groupSignals) process.off(signal, waitForChild);
    process.off('SIGTERM', forwardTerminate);
  }
}

function commandEnvironment(valuesByName: Record<string, string>): NodeJS.ProcessEnv {
  const env = buildAllowlistedChildEnv(process.env, process.platform);
  for (const key of Object.keys(env)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (name.startsWith('LC_') || name === 'CI' || Object.hasOwn(valuesByName, name)) delete env[key];
  }
  return { ...env, ...valuesByName };
}

export async function runSecretsCommand(parsed: Extract<ParsedCommand, { kind: 'run' }>, askSecretsEnv: (body: AgentSecretsRequest) => Promise<unknown>): Promise<number> {
  const [command, ...commandArguments] = parsed.positionals;
  if (command === undefined) {
    console.error('glimmervoid secrets run: run needs a command, for example "glimmervoid secrets run --only API_KEY -- npm test"');
    return 1;
  }
  if (typeof parsed.values.only !== 'string') {
    console.error('glimmervoid secrets run: name the required keys with --only NAME[,NAME] before --');
    return 1;
  }
  const request = AgentSecretsRequest.safeParse({ only: parsed.values.only.split(',') });
  if (!request.success) {
    console.error(`glimmervoid secrets run: --only needs distinct comma-separated names. ${request.error.issues[0]?.message}`);
    return 1;
  }
  const { only } = request.data;
  const response = await askSecretsEnv(request.data);
  const answer = AgentSecretsEnvReply.safeParse(response);
  if (!answer.success) {
    const refusal = AgentRefusal.safeParse(response);
    console.error(`glimmervoid secrets run: ${refusal.success ? refusal.data.error : 'Glimmervoid gave no usable vault reply'}`);
    return 1;
  }
  const reply = answer.data;
  const { commandStatus, valuesByName } = reply;
  if (commandStatus !== 'delivered') {
    console.error(`glimmervoid secrets run: ${COMMAND_PROBLEM[commandStatus]}`);
    return needExitCode({ command: commandStatus });
  }
  if (reply.missingNames.length || Object.keys(valuesByName).length !== only.length || only.some((name) => !Object.hasOwn(valuesByName, name))) {
    console.error('glimmervoid secrets run: the server did not return exactly the requested keys');
    return 1;
  }
  for (const name of only) {
    const problem = commandValueProblem(name, valuesByName[name], process.platform);
    if (problem) {
      console.error(`glimmervoid secrets run: ${name}: ${problem}`);
      return 1;
    }
  }
  return runWithEnvironment(command, commandArguments, commandEnvironment(valuesByName), Object.values(valuesByName), parsed.values.binary === true);
}
