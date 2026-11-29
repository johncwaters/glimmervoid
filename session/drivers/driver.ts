import type { McpServer, PermissionOption, SessionUpdate, StopReason, ToolKind } from "@agentclientprotocol/sdk";
import type { LaunchPlan } from "../../shared/agent-models-core.ts";
import type { ModelSelection } from "../../shared/contracts/agent-models.ts";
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
  allowFreshFallbackOnLoadFailure?: boolean;
  mcpServers?: McpServer[];
  sessionEnv?: Readonly<Record<string, string>>;
  modelSelection?: ModelSelection | null;
  isCleanHome?: boolean;
  claudePluginDirs?: readonly string[];
  packContextLines?: readonly string[];
}

interface AgentStart {
  isStartSuperseded: () => boolean;
  resumePrompt: string | null;
  launchPlan: LaunchPlan;
  launchSecretEnv: Record<string, string>;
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

type DriverFailureStage = "open" | "prompt";

type DriverPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

interface DriverPermissionRequest {
  toolCallId: string;
  title: string | null;
  toolKind: ToolKind | null;
  rawInput: unknown;
  locationPaths: readonly string[];
  options: readonly PermissionOption[];
  withdrawn: AbortSignal;
  respond(outcome: DriverPermissionOutcome): void;
}

type DriverQuestionAnswer =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" | "cancel" };

interface DriverQuestion {
  toolCallId: string | null;
  message: string | null;
  requestedSchema: Record<string, unknown>;
  withdrawn: AbortSignal;
  respond(answer: DriverQuestionAnswer): void;
}

type DriverEvent =
  | { kind: "output"; data: string }
  | { kind: "agent-session"; agentSessionId: string; isResumed: boolean }
  | { kind: "prompt"; agentSessionId: string; text: string }
  | { kind: "update"; agentSessionId: string; update: SessionUpdate }
  | { kind: "permission"; request: DriverPermissionRequest }
  | { kind: "question"; question: DriverQuestion }
  | { kind: "turn-end"; stopReason: StopReason }
  | { kind: "prompt-error"; message: string }
  | { kind: "failure"; stage: DriverFailureStage; message: string }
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
  | { kind: "acp"; command: { file: string; args: string[] }; mcpServers: McpServer[]; clientVersion: string }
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

const SESSION_DRIVER_EVENTS = Object.freeze({
  agentSession: "driver-agent-session",
  prompt: "driver-prompt",
  update: "driver-update",
  permission: "driver-permission",
  question: "driver-question",
  turnEnd: "driver-turn-end",
  promptError: "driver-prompt-error",
} as const);

interface SessionDriverEventPayloads {
  [SESSION_DRIVER_EVENTS.agentSession]: { agentSessionId: string; isResumed: boolean };
  [SESSION_DRIVER_EVENTS.prompt]: { agentSessionId: string; text: string };
  [SESSION_DRIVER_EVENTS.update]: { agentSessionId: string; update: SessionUpdate; isInTurn: boolean };
  [SESSION_DRIVER_EVENTS.permission]: { request: DriverPermissionRequest };
  [SESSION_DRIVER_EVENTS.question]: { question: DriverQuestion };
  [SESSION_DRIVER_EVENTS.turnEnd]: { stopReason: StopReason };
  [SESSION_DRIVER_EVENTS.promptError]: { message: string };
}

export { NO_TERMINAL_MEMBERS, SESSION_DRIVER_EVENTS };
export type {
  AgentStart,
  AgentStartPort,
  DriverEvent,
  DriverFailureStage,
  DriverLaunch,
  DriverListener,
  DriverPermissionOutcome,
  DriverPermissionRequest,
  DriverQuestion,
  DriverQuestionAnswer,
  InputReadySessionDriver,
  SessionDriver,
  SessionDriverChoice,
  SessionDriverEventPayloads,
};
