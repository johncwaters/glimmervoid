import path from 'node:path';
import {
  AcpAgentDeclarations,
  BUILTIN_ACP_AGENT_IDS,
  configIssueMessage,
} from '../../shared/contracts/config.ts';
import type { PinnedArchive } from '../../shared/contracts/pinned-archive.ts';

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
  | { kind: 'adapter-binary'; file: string; args: string[] }
  | { kind: 'adapter-download'; archive: PinnedArchive }
  | { kind: 'unresolved'; file: string; args: string[] };

interface AcpLaunchHost {
  resolvedCommandPath: string | null;
  adapterArchive: PinnedArchive | null;
  readyAdapterPath: string | null;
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

function planAcpLaunch(command: { file: string; args: readonly string[] }, host: AcpLaunchHost): AcpLaunchPlan {
  if (host.resolvedCommandPath !== null) return { kind: 'declared', file: command.file, args: [...command.args], resolvedPath: host.resolvedCommandPath };
  if (host.adapterArchive === null) return { kind: 'unresolved', file: command.file, args: [...command.args] };
  if (host.readyAdapterPath !== null) return { kind: 'adapter-binary', file: host.readyAdapterPath, args: [] };
  return { kind: 'adapter-download', archive: host.adapterArchive };
}

function formatAcpAgentDoctorValue(entry: AcpAgentEntry, plan: AcpLaunchPlan): string {
  const commandLine = [entry.command, ...entry.args].map(displayedCommandWordOf).join(' ');
  if (plan.kind === 'unresolved') return `${commandLine}: not found on PATH`;
  if (plan.kind === 'adapter-binary') return `${commandLine}: not found on PATH, runs the fetched release ${plan.file}`;
  if (plan.kind === 'adapter-download') return `${commandLine}: not found on PATH, Glimmervoid fetches the ${plan.archive.name} ${plan.archive.version} release on first use`;
  if (isNpxCommand(entry.command)) return `${commandLine}: ${plan.resolvedPath}, npx fetches the package on first use`;
  return `${commandLine}: ${plan.resolvedPath}`;
}

export {
  BUILT_IN_ACP_AGENTS,
  buildAcpAgentTable,
  formatAcpAgentDoctorValue,
  planAcpLaunch,
  resolveAcpAgentLaunch,
};
export type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentTableResult, AcpLaunchPlan };
