import type { SessionState } from "../../shared/states.ts";
import type { DeliverOptions, DeliveryOutcome } from "../core/input-delivery-core.ts";
import type { InputReadyCondition } from "../core/input-ready-core.ts";
import type { OutputRingStats } from "../core/output-ring.ts";
import type { createSessionHookLifecycle } from "../session-hook-lifecycle.ts";
import type { SessionLaunch } from "../session-launch.ts";
import type { PtyDriver } from "./pty-driver.ts";

interface DriverLaunch {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  scopeUnit: string | null;
  resumeAgentSessionId: string | null;
}

interface AgentStart {
  isStartSuperseded: () => boolean;
  resumePrompt: string | null;
  launchArgs: string[];
}

interface AgentStartPort {
  sessionId: string;
  agentId: () => string;
  launcher: () => SessionLaunch;
  hooks: () => ReturnType<typeof createSessionHookLifecycle>;
  cwd: () => string;
  agentToken: () => string | null;
  prependPathDirs: () => string[];
  isCleanHome: () => boolean;
  initialPrompt: () => string | null;
  abandonSpawn: (cause: unknown) => void;
  transitionToSpawned: (spawnCwdExists: boolean) => boolean;
  failSpawn: () => void;
  watchSandboxLogin: () => void;
}

type DriverEvent =
  | { kind: "output"; data: string }
  | { kind: "exit"; exitCode: number; signal: number | undefined };

type DriverListener = (event: DriverEvent) => void;

interface SessionDriver {
  readonly hasTerminal: boolean;
  readonly pid: number | null;
  readonly scopeUnit: string | null;
  readonly isLive: boolean;
  start(launch: DriverLaunch): void;
  startAgent(agentStart: AgentStart): Promise<void>;
  releaseOpenAsks(): void;
  resetForStart(): void;
  reopenDetection(): void;
  send(text: string, options: DeliverOptions): DeliveryOutcome;
  interrupt(): void;
  stop(): boolean;
  subscribe(listener: DriverListener): () => void;
  readonly terminal: PtyDriver | null;
  liveHandle(): { pid: number; scopeUnit: string | null } | null;
  forget(): void;
  markExited(): void;
  resize(cols: number, rows: number): number | null;
  hasPendingPaste(): boolean;
  clearPendingPaste(): void;
  isDeliveryInFlight(isPromptOpen: boolean): boolean;
  outputStats(): OutputRingStats | null;
  writeRaw(text: string, state: SessionState): boolean;
  dispose(): void;
  armInputReadyFallback(): void;
  cancelInputReadyFallback(): void;
  noteHookSignal(): void;
}

interface InputReadySessionDriver extends SessionDriver {
  inputReadyCondition(): InputReadyCondition | undefined;
}

type SessionDriverChoice =
  | { kind: "pty" }
  | { kind: "stopped"; reason: string };

type NoTerminalMemberName =
  | "terminal"
  | "forget"
  | "markExited"
  | "resize"
  | "hasPendingPaste"
  | "clearPendingPaste"
  | "isDeliveryInFlight"
  | "outputStats"
  | "writeRaw"
  | "dispose"
  | "armInputReadyFallback"
  | "cancelInputReadyFallback"
  | "noteHookSignal"
  | "reopenDetection";

const NO_TERMINAL_MEMBERS: Pick<SessionDriver, NoTerminalMemberName> = Object.freeze({
  terminal: null,
  forget() {},
  markExited() {},
  resize: () => null,
  hasPendingPaste: () => false,
  clearPendingPaste() {},
  isDeliveryInFlight: (isPromptOpen: boolean) => isPromptOpen,
  outputStats: () => null,
  writeRaw: () => false,
  dispose() {},
  armInputReadyFallback() {},
  cancelInputReadyFallback() {},
  noteHookSignal() {},
  reopenDetection() {},
});

export { NO_TERMINAL_MEMBERS };
export type {
  AgentStart,
  AgentStartPort,
  DriverEvent,
  DriverLaunch,
  DriverListener,
  InputReadySessionDriver,
  SessionDriver,
  SessionDriverChoice,
};
