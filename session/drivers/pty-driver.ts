import fs from "node:fs";
import { mcpLaunchFor } from "../../mcp/core/agent-config.ts";
import { cleanHomeArgs } from "../../shared/agent-models-core.ts";
import { clock } from "../../shared/clock.ts";
import { STATES } from "../../shared/states.ts";
import { errorMessage } from "../../shared/text.ts";
import { unrefTimer } from "../../shared/timer-deps.ts";
import { describeEarlyExit, EXIT_OUTPUT_READ_CHARS } from "../core/early-exit-core.ts";
import { NO_INPUT_READY_SCAN, scanInputReady } from "../core/input-ready-core.ts";
import type { InputReadyCondition } from "../core/input-ready-core.ts";
import { isBenignPtySocketError } from "../core/pty-error-core.ts";
import { claudePluginArgs } from "../core/pack-session-core.ts";
import { DETACHED_DESKTOP_BUS_ADDRESS } from "../core/spawn-env.ts";
import type { SpawnEnv } from "../core/spawn-env.ts";
import { scanTerminalColorQueries } from "../core/terminal-color-query.ts";
import type { TerminalColors } from "../core/terminal-color-query.ts";
import { LONE_ESCAPE } from "../core/waiting-input-core.ts";
import type { AgentAdapter } from "../adapters/index.ts";
import { createSessionOutput } from "../session-output.ts";
import type { SessionOutputOptions } from "../session-output.ts";
import { signalWindowChangeBelow } from "../window-change-signal.ts";
import type { AgentStart, AgentStartPort, DriverEvent, DriverLaunch, DriverListener, InputReadySessionDriver } from "./driver.ts";
import { resolveTerminalHost, spawnHere, spawnWithNodePty } from "./terminal-host.ts";
import type { PtySpawn, SessionPty, TerminalHost, TerminalKeeperAccess, TerminalLaunch } from "./terminal-host.ts";

type PtyLifecycle = "idle" | "live" | "exited";

interface PtyStartPort extends AgentStartPort {
  adapter: () => AgentAdapter;
  dangerouslySkipPermissions: () => boolean;
  extraArgs: () => string[];
  armTitleGate: () => void;
  noteLaunchEnv: (env: SpawnEnv) => void;
  planLaunchPrompt: (env: SpawnEnv, resumePrompt: string | null) => { resumeSessionId: string | null; launchPrompt: string | null };
  writeRecordingHeader: (size: { cols: number; rows: number }) => void;
  superviseLaunchPrompt: (launchPrompt: string | null) => void;
}

interface PtyDriverOptions extends Omit<SessionOutputOptions, "hasLivePty"> {
  sessionId: string;
  spawn: PtySpawn | null;
  platform: () => NodeJS.Platform;
  sessionName: () => string;
  inputReadyCondition: () => InputReadyCondition | undefined;
  inputReadyFallbackMs: () => number;
  isInputReady: () => boolean;
  noteInputReady: () => void;
  transitionOnFirstOutput: () => void;
  noteOutput: (data: string) => void;
  feedTitle: (data: string) => void;
  terminalColors: () => TerminalColors;
  signalsWindowChange: () => boolean;
  killTree: (pid: number) => void;
  onSocketFailure: () => void;
  startPort: PtyStartPort;
  reopenDetection: () => void;
}

interface TakenOverTerminal {
  agentDoorPort: number;
  scopeUnit: string | null;
  size: { cols: number; rows: number };
}

interface PtyDriver extends InputReadySessionDriver {
  canOutliveServer(): boolean;
  recordHandover(handover: string): void;
  takeOver(terminal: SessionPty, from: TakenOverTerminal): void;
  leaveRunning(): void;
  readonly output: ReturnType<typeof createSessionOutput>;
  readonly process: SessionPty | null;
  readonly isMarkedLive: boolean;
  adoptProcess(process: SessionPty | null): void;
  setLive(isLive: boolean): void;
  streamOutput(): void;
  handleOutput(data: string): void;
  write(text: string): boolean;
  ptySize(): { cols: number; rows: number; seq: number };
  resetForStart(): void;
  spawnFunction(): PtySpawn;
  useSpawnFunction(spawn: PtySpawn): void;
  useTerminalKeeper(terminalKeeper: TerminalKeeperAccess | null): void;
  pendingTakeover(): Promise<void> | null;
  agentDoorPort(): number | null;
}

function guardInputSocket(spawned: SessionPty, sessionId: string): void {
  try {
    spawned._agent?.inSocket?.on("error", (error) => {
      console.warn(`[session ${sessionId}] pty input socket error (ignored): ${error.message}`);
    });
  } catch {

  }
}

const LAUNCHED_BY_AN_EARLIER_SERVER_MS = 0;

function noteEarlyExit(sessionId: string, output: PtyDriver["output"], exit: Omit<Parameters<typeof describeEarlyExit>[0], "output">): string | null {
  const earlyExit = describeEarlyExit({ ...exit, output: output.since(Math.max(0, output.stats().total - EXIT_OUTPUT_READ_CHARS)).data });
  if (earlyExit) console.warn(`[session ${sessionId}] ${earlyExit}`);
  return earlyExit;
}

async function redrawScreen(terminal: SessionPty, output: PtyDriver["output"]): Promise<void> {
  const { cols, rows } = output.ptySize();
  terminal.resize(cols, Math.max(1, rows - 1));
  await signalWindowChangeBelow(terminal.pid);
  const current = output.ptySize();
  terminal.resize(current.cols, current.rows);
}

async function spawnAtLatestSize(terminalHost: TerminalHost, launch: Omit<TerminalLaunch, "size">, output: PtyDriver["output"]): Promise<SessionPty> {
  const size = output.ptySize();
  const spawned = await terminalHost.spawn({ ...launch, size });
  const latest = output.ptySize();
  if (latest.cols !== size.cols || latest.rows !== size.rows) spawned.resize(latest.cols, latest.rows);
  return spawned;
}

function createPtyDriver(options: PtyDriverOptions): PtyDriver {
  const listeners = new Set<DriverListener>();
  let ptyProcess: SessionPty | null = null;
  let scopeUnit: string | null = null;
  let lifecycle: PtyLifecycle = "idle";
  let resizeSeq = 0;
  let pendingColorQuery = "";
  let inputReadyScan = NO_INPUT_READY_SCAN;
  let inputReadyFallbackTimer: NodeJS.Timeout | null = null;

  let spawnFunction: PtySpawn = options.spawn || spawnWithNodePty;
  let terminalKeeper: TerminalKeeperAccess | null = null;
  let agentDoorPort: number | null = null;

  function isLive(): boolean {
    return ptyProcess !== null && lifecycle === "live";
  }

  const output = createSessionOutput({
    ...options,
    hasLivePty: () => !options.isDestroyed() && isLive(),
  });

  function emit(event: DriverEvent): void {
    for (const listener of listeners) listener(event);
  }

  function handleSocketError(error: unknown): void {
    if (isBenignPtySocketError(error)) return;
    if (lifecycle !== "live") return;
    console.warn(`[session ${options.sessionId}] pty socket error: ${errorMessage(error)} - killing the session`);
    options.onSocketFailure();
  }

  function guardUnixSocket(): void {
    if (options.platform() === "win32") return;
    try {
      ptyProcess?.on?.("error", (error) => handleSocketError(error));
    } catch {

    }
  }

  function start(launch: DriverLaunch): void {
    superviseProcess(spawnHere(spawnFunction, { ...launch, size: output.ptySize() }), launch.scopeUnit);
  }

  function superviseProcess(spawned: SessionPty, spawnedScopeUnit: string | null, launchedAtMs = clock.nowMs()): void {
    ptyProcess = spawned;
    scopeUnit = spawnedScopeUnit;
    lifecycle = "live";
    guardInputSocket(spawned, options.sessionId);
    guardUnixSocket();
    spawned.onExit(({ exitCode, signal }) => {
      const earlyExit = noteEarlyExit(options.sessionId, output, { agentId: options.startPort.agentId(), exitCode, signal, aliveMs: clock.nowMs() - launchedAtMs, wasStopRequested: lifecycle === "exited" });
      emit({ kind: "exit", exitCode, signal, earlyExit });
    });
  }

  async function startAgent({ isStartSuperseded, resumePrompt, launchArgs }: AgentStart): Promise<void> {
    const port = options.startPort;
    const hooks = port.hooks();
    const launcher = port.launcher();
    const adapter = port.adapter();
    await hooks.prepare();
    if (adapter.trustFolder) {
      await adapter.trustFolder(port.cwd(), launcher.buildEnv({ prependPathDirs: port.prependPathDirs() }))
        .catch((error: unknown) => console.warn(`[session:${options.sessionName()}] ${errorMessage(error)}`));
    }
    const terminalHost = await resolveTerminalHost(spawnFunction, launcher.isSandboxed ? null : terminalKeeper);
    if (isStartSuperseded()) return;
    agentDoorPort = terminalHost.agentDoorPort;
    const hookInjection = hooks.inject();
    if (hookInjection.refusal) {
      port.abandonSpawn(new Error(hookInjection.refusal));
      return;
    }
    const mcpLaunch = mcpLaunchFor({ agentId: port.agentId(), listenerPort: hooks.listenerPort(), sessionId: options.sessionId, agentToken: port.agentToken(), packServers: launcher.packMcpServers });
    const settingsArgs = [...hookInjection.args, ...mcpLaunch.args];

    port.armTitleGate();
    const injectedEnv = { ...hookInjection.env, ...launcher.agentApiEnv(), ...launcher.packMcpEnv, ...mcpLaunch.env, ...launcher.gitEnv() };
    const baseLaunchEnv = launcher.launchSpawnEnv();
    const spawnExtraEnv = Object.keys(injectedEnv).length > 0
      ? { ...(baseLaunchEnv || {}), ...injectedEnv }
      : baseLaunchEnv;

    const env = launcher.buildEnv({
      prependPathDirs: port.prependPathDirs(),
      extraEnv: spawnExtraEnv,
    });
    port.noteLaunchEnv(env);
    if (await launcher.shouldDetachDesktopBus()) env.DBUS_SESSION_BUS_ADDRESS = DETACHED_DESKTOP_BUS_ADDRESS;

    const { resumeSessionId, launchPrompt } = port.planLaunchPrompt(env, resumePrompt);
    const pathEnvKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
    const shellPolicyReading = adapter.readShellPolicy ? await adapter.readShellPolicy(port.cwd(), env) : null;
    const agentArgs = adapter.buildArgs({
      dangerouslySkipPermissions: port.dangerouslySkipPermissions(),
      resumeSessionId,
      cwd: port.cwd(),
      shellPath: pathEnvKey ? (env[pathEnvKey] ?? null) : null,
      prependPathDirs: port.prependPathDirs(),
      shellEnv: env,
      injectedEnvKeys: Object.keys(injectedEnv),
      extraArgs: [...port.extraArgs(), ...launchArgs, ...cleanHomeArgs(adapter.id, port.isCleanHome()), ...claudePluginArgs(adapter.id, launcher.packLaunch), ...launcher.osSandboxArgs(port.dangerouslySkipPermissions())],
      initialPrompt: launchPrompt,
      shellPolicyReading,
    });

    if (isStartSuperseded()) {
      hooks.cleanup();
      return;
    }
    const agentCommand = launcher.spawnCommandFor({ settingsArgs, agentArgs });
    const sandboxedCommand = await launcher.sandboxedCommand(agentCommand, env, Object.keys(spawnExtraEnv ?? {}), isStartSuperseded);
    if (sandboxedCommand === null) return;
    const { file, args } = sandboxedCommand;
    const { launch, scopeUnit: spawnScopeUnit } = terminalHost.scoped(options.sessionId, sandboxedCommand);

    try {
      const spawned = await spawnAtLatestSize(terminalHost, { ...launch, cwd: port.cwd() }, output);
      if (isStartSuperseded()) return endSupersededProcess(spawned);
      superviseProcess(spawned, spawnScopeUnit);
    } catch (err) {
      return isStartSuperseded() ? undefined : port.abandonSpawn(err);
    }

    const spawnCwdExists = fs.existsSync(port.cwd());
    if (spawnCwdExists) hooks.confirmSaneYoloActive();
    if (!port.transitionToSpawned(spawnCwdExists)) {
      hooks.deactivateSaneYolo();
      hooks.cleanup();
      port.failSpawn();
      return;
    }

    port.watchSandboxLogin();

    const initialPrompt = port.initialPrompt();
    const argsForLog = initialPrompt
      ? args.map((a) => a.replace(initialPrompt, `<prompt:${initialPrompt.length}c>`)).join(" ")
      : args.join(" ");
    console.log(
      `[session ${options.sessionId}] spawn: ${file} ${argsForLog} (cwd=${port.cwd()}${spawnScopeUnit === null ? "" : `, scope=${spawnScopeUnit}`})`,
    );

    port.writeRecordingHeader(output.ptySize());

    streamOutput();
    port.superviseLaunchPrompt(launchPrompt);
  }

  function endSupersededProcess(spawned: SessionPty): void {
    spawned.onData(() => {});
    options.killTree(spawned.pid);
  }

  function streamOutput(): void {
    ptyProcess?.onData((outputText, isReadBefore) => (isReadBefore ? showOutput(outputText) : handleOutput(outputText)));
  }

  function takeOver(terminal: SessionPty, { agentDoorPort: doorPort, scopeUnit: runningScopeUnit, size }: TakenOverTerminal): void {
    agentDoorPort = doorPort;
    output.rememberSize(size.cols, size.rows);
    superviseProcess(terminal, runningScopeUnit, LAUNCHED_BY_AN_EARLIER_SERVER_MS);
    streamOutput();
    redrawScreen(terminal, output).catch((error: unknown) => console.warn(`[session ${options.sessionId}] the screen was not redrawn: ${errorMessage(error)}`));
  }

  function cancelInputReadyFallback(): void {
    if (!inputReadyFallbackTimer) return;
    clearTimeout(inputReadyFallbackTimer);
    inputReadyFallbackTimer = null;
  }

  function noteInputReady(): void {
    cancelInputReadyFallback();
    options.noteInputReady();
  }

  function onInputReadyFallbackExpired(): void {
    if (options.isDestroyed() || options.getState() !== STATES.STARTING) return;
    const waitedSeconds = Math.round(options.inputReadyFallbackMs() / 1000);
    if (options.inputReadyCondition() !== "startup-hook") {
      console.warn(`[session:${options.sessionName()}] the agent showed no input-ready signal within ${waitedSeconds}s of first output - treating it as ready to take input`);
      noteInputReady();
      return;
    }
    console.warn(`[session:${options.sessionName()}] the agent showed no input-ready signal within ${waitedSeconds}s of first output - showing the session as idle (detection is degraded); Chat keeps holding messages until the signal arrives`);
    options.transitionOnFirstOutput();
  }

  function armInputReadyFallback(): void {
    cancelInputReadyFallback();
    const timer = setTimeout(() => {
      inputReadyFallbackTimer = null;
      onInputReadyFallbackExpired();
    }, options.inputReadyFallbackMs());
    inputReadyFallbackTimer = timer;
    unrefTimer(timer);
  }

  function noteHookSignal(): void {
    if (!options.isInputReady() && options.inputReadyCondition() === "startup-hook") noteInputReady();
  }

  function scanForInputReady(data: string): void {
    if (options.isInputReady()) return;
    const { isReady, scan } = scanInputReady(options.inputReadyCondition(), inputReadyScan, data);
    inputReadyScan = scan;
    if (isReady) noteInputReady();
  }

  function answerColorQueries(data: string): void {
    const scan = scanTerminalColorQueries(pendingColorQuery, data, options.terminalColors());
    pendingColorQuery = scan.pending;
    for (const reply of scan.replies) options.write(reply);
  }

  function handleOutput(data: string): void {
    if (options.isDestroyed()) return;
    options.noteOutput(data);
    scanForInputReady(data);
    options.feedTitle(data);
    answerColorQueries(data);
    showOutput(data);
  }

  function showOutput(outputText: string): void {
    if (options.isDestroyed()) return;
    output.push(outputText);
    emit({ kind: "output", data: outputText });
  }

  function write(text: string): boolean {
    if (!ptyProcess || lifecycle !== "live") return false;
    ptyProcess.write(text);
    return true;
  }

  function resize(cols: number, rows: number): number | null {
    if (!output.rememberSize(cols, rows)) return null;
    if (ptyProcess) {
      try {
        ptyProcess.resize(cols, rows);
      } catch {}
      if (options.signalsWindowChange()) void signalWindowChangeBelow(ptyProcess.pid);
    }
    resizeSeq += 1;
    return resizeSeq;
  }

  function writeRaw(text: string): boolean {
    if (!write(text)) return false;
    return true;
  }

  function stop(): boolean {
    if (!ptyProcess) return false;
    lifecycle = "exited";
    options.killTree(ptyProcess.pid);
    return true;
  }

  const driver: PtyDriver = {
    hasTerminal: true,
    get pid() { return ptyProcess ? ptyProcess.pid : null; },
    get scopeUnit() { return scopeUnit; },
    get isLive() { return isLive(); },
    get process() { return ptyProcess; },
    get isMarkedLive() { return lifecycle === "live"; },
    get terminal() { return driver; },
    output,
    start,
    startAgent,
    releaseOpenAsks() {},
    send: (text, deliverOptions) => output.deliver(text, deliverOptions),
    interrupt: () => { write(LONE_ESCAPE); },
    stop,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    adoptProcess(process) { ptyProcess = process; },
    setLive(isLiveNow) { lifecycle = isLiveNow ? "live" : "exited"; },
    liveHandle: () => (ptyProcess ? { pid: ptyProcess.pid, scopeUnit } : null),
    forget() { ptyProcess = null; scopeUnit = null; },
    markExited() { lifecycle = "exited"; },
    streamOutput,
    handleOutput,
    canOutliveServer: () => isLive() && ptyProcess?.record !== undefined,
    recordHandover: (handover) => ptyProcess?.record?.(handover),
    takeOver,
    leaveRunning() {
      ptyProcess = null;
      lifecycle = "idle";
    },
    write,
    writeRaw,
    resize,
    hasPendingPaste: () => output.hasPendingPaste(), hasUnsentComposerText: () => output.hasUnsentComposerText(),
    clearPendingPaste: () => output.clearPendingPaste(),
    isDeliveryInFlight: () => output.isDeliveryInFlight(),
    dispose: () => output.disposeScreenKeeper(),
    inputReadyCondition: options.inputReadyCondition,
    armInputReadyFallback,
    cancelInputReadyFallback,
    noteHookSignal,
    ptySize() {
      const size = output.ptySize();
      return { cols: size.cols, rows: size.rows, seq: resizeSeq };
    },
    resetForStart() {
      inputReadyScan = NO_INPUT_READY_SCAN;
      output.reset();
    },
    spawnFunction: () => spawnFunction,
    useSpawnFunction(spawn) { spawnFunction = spawn; },
    useTerminalKeeper(access) { terminalKeeper = access; },
    pendingTakeover: () => terminalKeeper?.pendingTakeover() ?? null,
    agentDoorPort: () => agentDoorPort,
    reopenDetection: options.reopenDetection,
  };
  return driver;
}

export { createPtyDriver };
export type { PtyDriver, PtySpawn, SessionPty };
