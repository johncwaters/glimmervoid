import path from 'node:path';
import {
  AcpAgentDeclarations,
  BUILTIN_ACP_AGENT_IDS,
  configIssueMessage,
} from '../../shared/contracts/config.ts';
import { isScriptFileName } from '../../shared/contracts/pinned-archive.ts';
import type { AdapterArchive, AdapterHostCommandDeclaration } from '../../shared/contracts/pinned-archive.ts';

const CLAUDE_ACP_PACKAGE_VERSION = '0.112.0';
const CODEX_ACP_PACKAGE_VERSION = '2.12.0';

interface AcpAgentEntry {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly isBuiltIn: boolean;
}

type AcpAgentTableResult =
  | { ok: true; entries: readonly AcpAgentEntry[]; entriesById: ReadonlyMap<string, AcpAgentEntry> }
  | { ok: false; error: string };

type AcpLaunchPlan =
  | { kind: 'declared'; file: string; args: string[]; resolvedPath: string }
  | { kind: 'adapter-binary'; file: string; args: string[]; env?: Record<string, string> }
  | { kind: 'adapter-download'; archive: AdapterArchive; env?: Record<string, string> }
  | { kind: 'unresolved'; file: string; args: string[]; reason?: string };

interface AdapterHostCommand {
  path: string;
  isRunnable: boolean;
}

interface AcpLaunchHost {
  resolvedCommandPath: string | null;
  adapterArchive: AdapterArchive | null;
  readyAdapterPath: string | null;
  adapterHostCommand?: AdapterHostCommand | null;
}

type AcpAgentLaunchResult =
  | { ok: true; entry: AcpAgentEntry; file: string; args: string[] }
  | { ok: false; error: string };

const BUILT_IN_ACP_AGENTS: readonly AcpAgentEntry[] = Object.freeze([
  Object.freeze({
    id: BUILTIN_ACP_AGENT_IDS[0],
    label: 'Claude Code',
    command: 'npx',
    args: Object.freeze(['-y', `@agentclientprotocol/claude-agent-acp@${CLAUDE_ACP_PACKAGE_VERSION}`]),
    isBuiltIn: true,
  }),
  Object.freeze({
    id: BUILTIN_ACP_AGENT_IDS[1],
    label: 'Codex CLI',
    command: 'npx',
    args: Object.freeze(['-y', `@agentclientprotocol/codex-acp@${CODEX_ACP_PACKAGE_VERSION}`]),
    isBuiltIn: true,
  }),
  Object.freeze({
    id: BUILTIN_ACP_AGENT_IDS[2],
    label: 'Antigravity',
    command: 'agy',
    args: Object.freeze(['acp']),
    isBuiltIn: true,
  }),
]);

function buildAcpAgentTable(extraRows: unknown = []): AcpAgentTableResult {
  const parsed = AcpAgentDeclarations.safeParse(extraRows);
  if (!parsed.success) return { ok: false, error: configIssueMessage(parsed.error) };
  const entries: AcpAgentEntry[] = [
    ...BUILT_IN_ACP_AGENTS,
    ...parsed.data.map((declaration) => Object.freeze({
      id: declaration.id,
      label: declaration.label,
      command: declaration.command,
      args: Object.freeze([...declaration.args]),
      isBuiltIn: false,
    })),
  ];
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  return { ok: true, entries: Object.freeze(entries), entriesById };
}

function resolveAcpAgentLaunch(agentId: string, extraRows: unknown = []): AcpAgentLaunchResult {
  const table = buildAcpAgentTable(extraRows);
  if (!table.ok) return table;
  const entry = table.entriesById.get(agentId);
  if (!entry) return { ok: false, error: `unknown ACP agent "${agentId}"` };
  return { ok: true, entry, file: entry.command, args: [...entry.args] };
}

function isNpxCommand(command: string): boolean {
  const baseName = path.posix.basename(command.replaceAll('\\', '/')).toLowerCase();
  return baseName === 'npx' || baseName === 'npx.cmd' || baseName === 'npx.exe';
}

function displayedCommandWordOf(commandWord: string): string {
  const isReadAsOneWord = commandWord !== '' && !/[\s"]/.test(commandWord);
  return isReadAsOneWord ? commandWord : `"${commandWord.replaceAll('"', '\\"')}"`;
}

const NODE_PROGRAM_NAMES: readonly string[] = ['node', 'node.exe'];
const SHELL_PROGRAM_NAMES: readonly string[] = ['sh', 'bash', 'dash', 'zsh', 'ksh'];
const TEXT_SHIM_EXTENSIONS: readonly string[] = ['.cmd', '.bat', '.ps1'];
const NAMES_NODE_PATTERN = /(^|[^a-z0-9])node/i;

function shebangProgramNamesOf(firstLine: string): string[] {
  if (!firstLine.startsWith('#!')) return [];
  return firstLine.slice(2).trim().split(/\s+/).map((word) => path.posix.basename(word.replaceAll('\\', '/')).toLowerCase());
}

function isTextShim(firstLine: string, realPath: string): boolean {
  const lowerCaseRealPath = realPath.toLowerCase();
  if (TEXT_SHIM_EXTENSIONS.some((extension) => lowerCaseRealPath.endsWith(extension))) return true;
  return shebangProgramNamesOf(firstLine).some((programName) => SHELL_PROGRAM_NAMES.includes(programName));
}

function isNodeScriptCommand(head: string, realPath: string): boolean {
  if (isScriptFileName(realPath)) return true;
  const firstLine = head.split('\n')[0]?.replace(/\r$/, '') ?? '';
  if (shebangProgramNamesOf(firstLine).some((programName) => NODE_PROGRAM_NAMES.includes(programName))) return true;
  return isTextShim(firstLine, realPath) && NAMES_NODE_PATTERN.test(head);
}

function unrunnableHostCommandReasonOf(declaredHostCommand: AdapterHostCommandDeclaration, adapterHostCommand: AdapterHostCommand | null): string {
  if (adapterHostCommand === null) return `no ${declaredHostCommand.name} is on PATH for the fetched adapter to run`;
  return `${adapterHostCommand.path} is a Node script with no node on PATH to run it; install ${declaredHostCommand.name}'s native build`;
}

function planAcpLaunch(command: { file: string; args: readonly string[] }, host: AcpLaunchHost): AcpLaunchPlan {
  if (host.resolvedCommandPath !== null) return { kind: 'declared', file: command.file, args: [...command.args], resolvedPath: host.resolvedCommandPath };
  if (host.adapterArchive === null) return { kind: 'unresolved', file: command.file, args: [...command.args] };
  const declaredHostCommand = host.adapterArchive.hostCommand;
  if (declaredHostCommand === undefined) return planFetchedAdapterLaunch(host.adapterArchive, host.readyAdapterPath);
  const adapterHostCommand = host.adapterHostCommand ?? null;
  if (adapterHostCommand === null || !adapterHostCommand.isRunnable) return { kind: 'unresolved', file: command.file, args: [...command.args], reason: unrunnableHostCommandReasonOf(declaredHostCommand, adapterHostCommand) };
  return planFetchedAdapterLaunch(host.adapterArchive, host.readyAdapterPath, { [declaredHostCommand.envName]: adapterHostCommand.path });
}

function planFetchedAdapterLaunch(adapterArchive: AdapterArchive, readyAdapterPath: string | null, env?: Record<string, string>): AcpLaunchPlan {
  const envPart = env === undefined ? {} : { env };
  if (readyAdapterPath !== null) return { kind: 'adapter-binary', file: readyAdapterPath, args: [], ...envPart };
  return { kind: 'adapter-download', archive: adapterArchive, ...envPart };
}

function hostCommandTextOf(plan: AcpLaunchPlan, declaredHostCommand: AdapterHostCommandDeclaration | undefined): string {
  if (declaredHostCommand === undefined) return '';
  if (plan.kind !== 'adapter-binary' && plan.kind !== 'adapter-download') return '';
  const hostCommandPath = plan.env?.[declaredHostCommand.envName];
  return hostCommandPath === undefined ? '' : ` with ${declaredHostCommand.name} at ${hostCommandPath}`;
}

function formatAcpAgentDoctorValue(entry: AcpAgentEntry, plan: AcpLaunchPlan, adapterArchive: AdapterArchive | null): string {
  const commandLine = [entry.command, ...entry.args].map(displayedCommandWordOf).join(' ');
  if (plan.kind === 'unresolved' && plan.reason !== undefined) return `${commandLine}: not found on PATH, and ${plan.reason}`;
  if (plan.kind === 'unresolved') return `${commandLine}: not found on PATH`;
  if (plan.kind === 'adapter-binary') return `${commandLine}: not found on PATH, runs the fetched ${plan.env === undefined ? 'release' : 'adapter'} ${plan.file}${hostCommandTextOf(plan, adapterArchive?.hostCommand)}`;
  if (plan.kind === 'adapter-download') return `${commandLine}: not found on PATH, Glimmervoid fetches the ${plan.archive.name} ${plan.archive.version} ${plan.env === undefined ? 'release' : 'package'} on first use${hostCommandTextOf(plan, adapterArchive?.hostCommand)}`;
  if (isNpxCommand(entry.command)) return `${commandLine}: ${plan.resolvedPath}, npx fetches the package on first use`;
  return `${commandLine}: ${plan.resolvedPath}`;
}

export {
  BUILT_IN_ACP_AGENTS,
  buildAcpAgentTable,
  formatAcpAgentDoctorValue,
  isNodeScriptCommand,
  planAcpLaunch,
  resolveAcpAgentLaunch,
};
export type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentTableResult, AcpLaunchPlan, AdapterHostCommand };
