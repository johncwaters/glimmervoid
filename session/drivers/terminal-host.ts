import { randomBytes } from "node:crypto";
import pty from "node-pty";
import { assertLaunchable } from "../../server/child-process-safe.ts";
import { requireExecutableSpawnHelper } from "../../server/node-pty-preflight.ts";
import { requireRelayExecutable } from "../../server/runtime-paths.ts";
import { withPtySpawnFailureCode } from "../core/pty-error-core.ts";
import { scopedLaunch, sessionScopeUnitName } from "../core/session-scope-core.ts";
import type { SpawnEnv } from "../core/spawn-env.ts";
import { resolveKeptSessionScopeHost, resolveSessionScopeHost } from "../systemd-user.ts";
import type { SessionScopeHost } from "../systemd-user.ts";
import type { TerminalKeeperClient } from "../terminal-keeper/keeper-client.ts";

interface SessionPty {
  readonly pid: number;
  onData(listener: (data: string, isReadBefore?: boolean) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  record?(handover: string): void;
  _agent?: { inSocket?: { on: (event: string, listener: (error: Error) => void) => unknown } };
  on?: (event: string, listener: (error: Error) => void) => unknown;
}

type PtySpawn = (
  file: string,
  args: string[],
  options: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions,
) => SessionPty;

interface AgentCommand {
  file: string;
  args: string[];
  env: SpawnEnv;
}

interface TerminalLaunch extends AgentCommand {
  cwd: string;
  size: { cols: number; rows: number };
}

interface TerminalHost {
  agentDoorPort: number | null;
  scoped(sessionId: string, command: AgentCommand): { launch: AgentCommand; scopeUnit: string | null };
  spawn(launch: TerminalLaunch): Promise<SessionPty>;
}

interface TerminalKeeperAccess {
  connect(): Promise<TerminalKeeperClient | null>;
  pendingTakeover(): Promise<void> | null;
}

const TERMINAL_NAME = "xterm-256color";

const spawnWithNodePty: PtySpawn = (file, args, spawnOptions) => {
  requireExecutableSpawnHelper();
  requireRelayExecutable();
  assertLaunchable(file);
  try {
    return pty.spawn(file, args, spawnOptions);
  } catch (error) {
    throw withPtySpawnFailureCode(error);
  }
};

function spawnHere(spawn: PtySpawn, { file, args, cwd, env, size }: TerminalLaunch): SessionPty {
  return spawn(file, args, { name: TERMINAL_NAME, cols: size.cols, rows: size.rows, cwd, env });
}

async function spawnInKeeper(keeper: TerminalKeeperClient, { file, args, cwd, env, size }: TerminalLaunch): Promise<SessionPty> {
  requireRelayExecutable();
  const definedEnv = Object.fromEntries(Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
  try {
    return await keeper.spawn({ file, args, env: definedEnv, cwd, terminalName: TERMINAL_NAME, cols: size.cols, rows: size.rows });
  } catch (error) {
    throw withPtySpawnFailureCode(error);
  }
}

function scopedBy(scopeHost: SessionScopeHost | null): TerminalHost["scoped"] {
  return (sessionId, { file, args, env }) => {
    if (scopeHost === null) return { launch: { file, args, env }, scopeUnit: null };
    const scopeUnit = sessionScopeUnitName(sessionId, randomBytes(4).toString("hex"));
    return { launch: scopedLaunch({ unitName: scopeUnit, ownerUnit: scopeHost.ownerUnit, file, args, env }), scopeUnit };
  };
}

async function resolveTerminalHost(spawn: PtySpawn, terminalKeeper: TerminalKeeperAccess | null): Promise<TerminalHost> {
  if (spawn !== spawnWithNodePty) return { agentDoorPort: null, scoped: scopedBy(null), spawn: async (launch) => spawnHere(spawn, launch) };
  const keeper = await terminalKeeper?.connect() ?? null;
  if (keeper === null) return { agentDoorPort: null, scoped: scopedBy(await resolveSessionScopeHost()), spawn: async (launch) => spawnHere(spawn, launch) };
  return { agentDoorPort: keeper.doorPort, scoped: scopedBy(await resolveKeptSessionScopeHost(keeper.pid)), spawn: (launch) => spawnInKeeper(keeper, launch) };
}

export { resolveTerminalHost, spawnHere, spawnWithNodePty };
export type { TerminalHost, TerminalLaunch, TerminalKeeperAccess, PtySpawn, SessionPty };
