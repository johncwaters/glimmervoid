import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { glimmervoidHomeDir } from '../../server/core/config-path-core.ts';
import { commandCandidatesOnPath } from '../../server/core/node-launch-core.ts';
import { createPinnedArchiveStore, hostKey } from '../../server/pinned-archive.ts';
import type { PinnedArchiveStore } from '../../server/pinned-archive.ts';
import { firstCommandOnPath } from '../../server/stable-node-path.ts';
import { AdapterArchive } from '../../shared/contracts/pinned-archive.ts';
import type { AdapterHostCommandDeclaration } from '../../shared/contracts/pinned-archive.ts';
import {
  BUILT_IN_ACP_AGENTS,
  buildAcpAgentTable,
  formatAcpAgentDoctorValue,
  isNodeScriptCommand,
  planAcpLaunch,
  resolveAcpAgentLaunch,
} from '../core/acp-agents-core.ts';
import type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentTableResult, AcpLaunchPlan, AdapterHostCommand } from '../core/acp-agents-core.ts';
import adapterArchivesJson from '../acp-adapter-archives.json' with { type: 'json' };

interface AcpCommandProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathExists?: (candidate: string) => boolean;
  readCommandFile?: (candidate: string) => CommandFileHead;
}

interface CommandFileHead {
  head: string;
  realPath: string;
}

interface AcpAgentResolvability {
  readonly id: string;
  readonly label: string;
  readonly path: string | null;
  readonly resolvable: boolean;
  readonly doctorValue: string;
}

const ADAPTER_DOWNLOAD_DEADLINE_MS = 30 * 60_000;
const BYTES_PER_MEGABYTE = 1_000_000;
const COMMAND_HEAD_READ_BYTES = 1024;
const ADAPTER_ALLOWED_URL_PREFIXES: readonly string[] = ['https://github.com/', 'https://registry.npmjs.org/@agentclientprotocol/'];

const ADAPTER_ARCHIVE_BY_AGENT_ID: Readonly<Record<string, AdapterArchive>> = z.record(z.string(), AdapterArchive).parse(adapterArchivesJson);

const adapterArchiveStoreByRootDir = new Map<string, PinnedArchiveStore>();

function adapterArchiveStore(): PinnedArchiveStore {
  const rootDir = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'adapters');
  const knownStore = adapterArchiveStoreByRootDir.get(rootDir);
  if (knownStore !== undefined) return knownStore;
  const store = createPinnedArchiveStore(rootDir, { allowedUrlPrefixes: ADAPTER_ALLOWED_URL_PREFIXES });
  adapterArchiveStoreByRootDir.set(rootDir, store);
  return store;
}

function isSameCommand(entry: AcpAgentEntry, command: { file: string; args: readonly string[] }): boolean {
  return entry.command === command.file && entry.args.length === command.args.length && entry.args.every((argument, index) => argument === command.args[index]);
}

function adapterArchiveForLaunch(agentId: string, command: { file: string; args: readonly string[] }): AdapterArchive | null {
  const builtInEntry = BUILT_IN_ACP_AGENTS.find((entry) => entry.id === agentId);
  if (builtInEntry === undefined || !isSameCommand(builtInEntry, command)) return null;
  const archive = ADAPTER_ARCHIVE_BY_AGENT_ID[agentId];
  if (archive === undefined || archive.assetByHost[hostKey()] === undefined) return null;
  return archive;
}

function readCommandFileSync(candidate: string): CommandFileHead {
  try {
    const headBytes = Buffer.alloc(COMMAND_HEAD_READ_BYTES);
    const fileDescriptor = fs.openSync(candidate, 'r');
    try {
      const bytesRead = fs.readSync(fileDescriptor, headBytes, 0, COMMAND_HEAD_READ_BYTES, 0);
      return { head: headBytes.subarray(0, bytesRead).toString('utf8'), realPath: fs.realpathSync(candidate) };
    } finally {
      fs.closeSync(fileDescriptor);
    }
  } catch {
    return { head: '', realPath: candidate };
  }
}

async function readCommandFile(candidate: string): Promise<CommandFileHead> {
  try {
    const fileHandle = await fsp.open(candidate, 'r');
    try {
      const { buffer, bytesRead } = await fileHandle.read(Buffer.alloc(COMMAND_HEAD_READ_BYTES), 0, COMMAND_HEAD_READ_BYTES, 0);
      return { head: buffer.subarray(0, bytesRead).toString('utf8'), realPath: await fsp.realpath(candidate) };
    } finally {
      await fileHandle.close();
    }
  } catch {
    return { head: '', realPath: candidate };
  }
}

function inheritedHostCommandPathOf(env: NodeJS.ProcessEnv, envName: string): string | null {
  const inheritedPath = env[envName];
  return inheritedPath === undefined || inheritedPath === '' ? null : inheritedPath;
}

function declaredHostCommandOf(adapterArchive: AdapterArchive | null, resolvedCommandPath: string | null): AdapterHostCommandDeclaration | undefined {
  if (adapterArchive === null || resolvedCommandPath !== null) return undefined;
  return adapterArchive.hostCommand;
}

async function hostCommandOnPath(declaredHostCommand: AdapterHostCommandDeclaration, env: NodeJS.ProcessEnv): Promise<AdapterHostCommand | null> {
  const hostCommandPath = inheritedHostCommandPathOf(env, declaredHostCommand.envName) ?? await firstCommandOnPath(declaredHostCommand.name, env);
  if (hostCommandPath === null) return null;
  const { head, realPath } = await readCommandFile(hostCommandPath);
  if (!isNodeScriptCommand(head, realPath)) return { path: hostCommandPath, isRunnable: true };
  return { path: hostCommandPath, isRunnable: await firstCommandOnPath('node', env) !== null };
}

async function planAdapterLaunch(agentId: string, command: { file: string; args: readonly string[] }, env: NodeJS.ProcessEnv): Promise<AcpLaunchPlan | null> {
  const adapterArchive = adapterArchiveForLaunch(agentId, command);
  if (adapterArchive === null) return null;
  const resolvedCommandPath = await firstCommandOnPath(command.file, env);
  const readyAdapterPath = resolvedCommandPath === null ? adapterArchiveStore().readyExecutablePath(adapterArchive) : null;
  const declaredHostCommand = declaredHostCommandOf(adapterArchive, resolvedCommandPath);
  const adapterHostCommand = declaredHostCommand === undefined ? null : await hostCommandOnPath(declaredHostCommand, env);
  return planAcpLaunch(command, { resolvedCommandPath, adapterArchive, readyAdapterPath, adapterHostCommand });
}

function adapterDownloadNoticeOf(archive: AdapterArchive): string {
  const downloadBytes = archive.assetByHost[hostKey()]?.bytes;
  const sizeText = downloadBytes === undefined ? '' : ` (${Math.round(downloadBytes / BYTES_PER_MEGABYTE)} MB)`;
  return `npx is not on PATH, so Glimmervoid is fetching the ${archive.name} ${archive.version} release${sizeText} once; the agent starts when it is ready.`;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandPathOn(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, pathExists: (candidate: string) => boolean): string | null {
  const platformPath = platform === 'win32' ? path.win32 : path.posix;
  if (platformPath.isAbsolute(command)) return pathExists(command) ? command : null;
  return commandCandidatesOnPath(command, env, platform).find(pathExists) ?? null;
}

function hostCommandOnPathSync(declaredHostCommand: AdapterHostCommandDeclaration, options: Required<AcpCommandProbeOptions>): AdapterHostCommand | null {
  const { env, platform, pathExists, readCommandFile: readHead } = options;
  const hostCommandPath = inheritedHostCommandPathOf(env, declaredHostCommand.envName) ?? commandPathOn(declaredHostCommand.name, env, platform, pathExists);
  if (hostCommandPath === null) return null;
  const { head, realPath } = readHead(hostCommandPath);
  if (!isNodeScriptCommand(head, realPath)) return { path: hostCommandPath, isRunnable: true };
  return { path: hostCommandPath, isRunnable: commandPathOn('node', env, platform, pathExists) !== null };
}

function describeAcpAgentResolvability(
  entry: AcpAgentEntry,
  options: AcpCommandProbeOptions = {},
): AcpAgentResolvability {
  const { platform = process.platform, env = process.env, pathExists = (candidate) => isExecutableFile(candidate, platform), readCommandFile: readHead = readCommandFileSync } = options;
  const resolvedPath = commandPathOn(entry.command, env, platform, pathExists);
  const adapterArchive = entry.isBuiltIn ? adapterArchiveForLaunch(entry.id, { file: entry.command, args: entry.args }) : null;
  const readyAdapterPath = resolvedPath === null && adapterArchive !== null ? adapterArchiveStore().readyExecutablePath(adapterArchive) : null;
  const declaredHostCommand = declaredHostCommandOf(adapterArchive, resolvedPath);
  const adapterHostCommand = declaredHostCommand === undefined ? null : hostCommandOnPathSync(declaredHostCommand, { platform, env, pathExists, readCommandFile: readHead });
  const plan = planAcpLaunch({ file: entry.command, args: entry.args }, { resolvedCommandPath: resolvedPath, adapterArchive, readyAdapterPath, adapterHostCommand });
  return {
    id: entry.id,
    label: entry.label,
    path: resolvedPath,
    resolvable: plan.kind !== 'unresolved',
    doctorValue: formatAcpAgentDoctorValue(entry, plan, adapterArchive),
  };
}

export {
  ADAPTER_DOWNLOAD_DEADLINE_MS,
  BUILT_IN_ACP_AGENTS,
  adapterArchiveStore,
  adapterDownloadNoticeOf,
  buildAcpAgentTable,
  describeAcpAgentResolvability,
  planAdapterLaunch,
  resolveAcpAgentLaunch,
};
export type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentResolvability, AcpAgentTableResult, AcpCommandProbeOptions };
