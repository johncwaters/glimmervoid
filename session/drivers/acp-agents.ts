import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { glimmervoidHomeDir } from '../../server/core/config-path-core.ts';
import { commandCandidatesOnPath } from '../../server/core/node-launch-core.ts';
import { createPinnedArchiveStore, hostKey } from '../../server/pinned-archive.ts';
import type { PinnedArchiveStore } from '../../server/pinned-archive.ts';
import { firstCommandOnPath } from '../../server/stable-node-path.ts';
import { PinnedArchive } from '../../shared/contracts/pinned-archive.ts';
import {
  BUILT_IN_ACP_AGENTS,
  buildAcpAgentTable,
  formatAcpAgentDoctorValue,
  planAcpLaunch,
  resolveAcpAgentLaunch,
} from '../core/acp-agents-core.ts';
import type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentTableResult, AcpLaunchPlan } from '../core/acp-agents-core.ts';
import adapterArchivesJson from '../acp-adapter-archives.json' with { type: 'json' };

interface AcpCommandProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathExists?: (candidate: string) => boolean;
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

const ADAPTER_ARCHIVE_BY_AGENT_ID: Readonly<Record<string, PinnedArchive>> = z.record(z.string(), PinnedArchive).parse(adapterArchivesJson);

const adapterArchiveStoreByRootDir = new Map<string, PinnedArchiveStore>();

function adapterArchiveStore(): PinnedArchiveStore {
  const rootDir = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'adapters');
  const knownStore = adapterArchiveStoreByRootDir.get(rootDir);
  if (knownStore !== undefined) return knownStore;
  const store = createPinnedArchiveStore(rootDir);
  adapterArchiveStoreByRootDir.set(rootDir, store);
  return store;
}

function isSameCommand(entry: AcpAgentEntry, command: { file: string; args: readonly string[] }): boolean {
  return entry.command === command.file && entry.args.length === command.args.length && entry.args.every((argument, index) => argument === command.args[index]);
}

function adapterArchiveForLaunch(agentId: string, command: { file: string; args: readonly string[] }): PinnedArchive | null {
  const builtInEntry = BUILT_IN_ACP_AGENTS.find((entry) => entry.id === agentId);
  if (builtInEntry === undefined || !isSameCommand(builtInEntry, command)) return null;
  const archive = ADAPTER_ARCHIVE_BY_AGENT_ID[agentId];
  if (archive === undefined || archive.assetByHost[hostKey()] === undefined) return null;
  return archive;
}

async function planAdapterLaunch(agentId: string, command: { file: string; args: readonly string[] }, env: NodeJS.ProcessEnv): Promise<AcpLaunchPlan | null> {
  const adapterArchive = adapterArchiveForLaunch(agentId, command);
  if (adapterArchive === null) return null;
  const resolvedCommandPath = await firstCommandOnPath(command.file, env);
  const readyAdapterPath = resolvedCommandPath === null ? adapterArchiveStore().readyExecutablePath(adapterArchive) : null;
  return planAcpLaunch(command, { resolvedCommandPath, adapterArchive, readyAdapterPath });
}

function adapterDownloadNoticeOf(archive: PinnedArchive): string {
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

function describeAcpAgentResolvability(
  entry: AcpAgentEntry,
  options: AcpCommandProbeOptions = {},
): AcpAgentResolvability {
  const { platform = process.platform, env = process.env, pathExists = (candidate) => isExecutableFile(candidate, platform) } = options;
  const resolvedPath = commandPathOn(entry.command, env, platform, pathExists);
  const adapterArchive = entry.isBuiltIn ? adapterArchiveForLaunch(entry.id, { file: entry.command, args: entry.args }) : null;
  const readyAdapterPath = resolvedPath === null && adapterArchive !== null ? adapterArchiveStore().readyExecutablePath(adapterArchive) : null;
  const plan = planAcpLaunch({ file: entry.command, args: entry.args }, { resolvedCommandPath: resolvedPath, adapterArchive, readyAdapterPath });
  return {
    id: entry.id,
    label: entry.label,
    path: resolvedPath,
    resolvable: plan.kind !== 'unresolved',
    doctorValue: formatAcpAgentDoctorValue(entry, plan),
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
