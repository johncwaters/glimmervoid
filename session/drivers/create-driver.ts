import { saneYoloHomeDir } from "../../server/hook-tools.ts";
import { ADAPTER_DOWNLOAD_NOTICE_EVENT } from "../../shared/contracts/trace.ts";
import type { AdapterDownloadNotice } from "../../shared/contracts/trace.ts";
import { ACP_TURN_AT_START } from "../core/acp-status-core.ts";
import type { InputReadyCondition } from "../core/input-ready-core.ts";
import type { ScreenKeeperFactory } from "../screen-keeper.ts";
import type { Session } from "../sessions.ts";
import { createAcpDriver } from "./acp-driver.ts";
import { NO_TERMINAL_MEMBERS } from "./driver.ts";
import type { AgentStartPort, InputReadySessionDriver, SessionDriver, SessionDriverChoice } from "./driver.ts";
import { createPtyDriver } from "./pty-driver.ts";
import type { PtySpawn } from "./pty-driver.ts";

type DriverSession = Pick<
  Session,
  | "id"
  | "name"
  | "state"
  | "agentId"
  | "dangerouslySkipPermissions"
  | "_agentToken"
  | "_prependPathDirs"
  | "_isCleanHome"
  | "_initialPrompt"
  | "_extraClaudeArgs"
  | "_recorder"
  | "_resumeSessionId"
  | "_acpLoadFallback"
  | "_acpTurn"
  | "_resumeCapture"
  | "_pendingAcpLaunchPrompt"
  | "_agentSetup"
  | "_approvals"
  | "_cancelDriverAsks"
  | "_abandonSpawn"
  | "_watchSandboxLogin"
  | "_armTitleGateForStart"
  | "_noteLoginPromptKindFor"
  | "_planTerminalLaunchPrompt"
  | "_deliverPtyInitialPrompt"
  | "_armResumeNoteFallback"
  | "_armPromptSupervisionLine"
  | "_resetDetectionSources"
  | "effectiveCwd"
  | "_platform"
  | "_startupSignals"
  | "_destroyed"
  | "_lastOperatorInputAt"
  | "_launch"
  | "_reaper"
  | "_hooks"
  | "_hookTools"
  | "_getTerminalColors"
  | "_adapter"
  | "_titleQuietFallbackMs"
  | "_noteInputReady"
  | "_noteOutput"
  | "_feedTitle"
  | "isBetweenTurns"
  | "write"
  | "start"
  | "restart"
  | "kill"
  | "transition"
  | "on"
  | "off"
  | "emit"
>;

interface TerminalDriverOptions {
  spawn: PtySpawn | null;
  replayBufferKB: number;
  screenKeeperFactory: ScreenKeeperFactory | null;
}

function inputReadyConditionOf(session: DriverSession): InputReadyCondition | undefined {
  const condition = session._adapter.inputReady;
  if (condition === "startup-hook" && !session._hooks.hasInjection()) return undefined;
  return condition;
}

function withInputReadyCondition(driver: SessionDriver, session: DriverSession): InputReadySessionDriver {
  return Object.assign(driver, { inputReadyCondition: () => inputReadyConditionOf(session) });
}

function agentStartPortOf(session: DriverSession): AgentStartPort {
  return {
    sessionId: session.id,
    agentId: () => session.agentId,
    launcher: () => session._launch,
    hooks: () => session._hooks,
    cwd: () => session.effectiveCwd(),
    agentToken: () => session._agentToken,
    prependPathDirs: () => session._prependPathDirs,
    isCleanHome: () => session._isCleanHome,
    initialPrompt: () => session._initialPrompt,
    abandonSpawn: (cause) => session._abandonSpawn(cause),
    transitionToSpawned: (spawnCwdExists) => session.transition("spawn_success", { spawnCwdExists }),
    failSpawn: () => {
      session.transition("spawn_fail", { reason: "spawn_cwd_missing" });
      session.kill();
    },
    watchSandboxLogin: () => session._watchSandboxLogin(),
  };
}

function createStoppedDriver(): SessionDriver {
  return {
    hasTerminal: false,
    pid: null,
    scopeUnit: null,
    isLive: false,
    start() {},
    async startAgent() {},
    releaseOpenAsks() {},
    resetForStart() {},
    send() { return { ok: false, kind: "refused", reason: "no-pty" }; },
    interrupt() {},
    stop() { return false; },
    subscribe() { return () => {}; },
    ...NO_TERMINAL_MEMBERS,
    liveHandle: () => null,
  };
}

function createTerminalDriver(session: DriverSession, terminalOptions: TerminalDriverOptions): InputReadySessionDriver {
  return createPtyDriver({
    sessionId: session.id,
    spawn: terminalOptions.spawn,
    platform: () => session._platform,
    sessionName: () => session.name,
    inputReadyCondition: () => inputReadyConditionOf(session),
    inputReadyFallbackMs: () => session._titleQuietFallbackMs,
    isInputReady: () => session._startupSignals.has("ready"),
    noteInputReady: () => session._noteInputReady(),
    transitionOnFirstOutput: () => { session.transition("first_output"); },
    noteOutput: (outputChunk) => session._noteOutput(outputChunk),
    feedTitle: (outputChunk) => session._feedTitle(outputChunk),
    terminalColors: () => session._getTerminalColors(),
    signalsWindowChange: () => session._launch.hasActiveSandbox,
    killTree: (pid) => session._reaper.kill(pid),
    onSocketFailure: () => session.kill(),
    maxBytes: terminalOptions.replayBufferKB * 1024,
    getState: () => session.state,
    isBetweenTurns: () => session.isBetweenTurns(),
    isDestroyed: () => session._destroyed,
    lastOperatorInputAt: () => session._lastOperatorInputAt,
    emptiesInputOnLineKill: () => session._adapter.emptiesInputOnLineKill === true,
    write: (text) => session.write(text),
    start: () => { session.start(); },
    restart: () => { session.restart(); },
    on: (event, listener) => { session.on(event, listener); },
    off: (event, listener) => { session.off(event, listener); },
    screenKeeperFactory: terminalOptions.screenKeeperFactory,
    onPasteExpired: (text) => { console.warn(`[session:${session.name}] dropped a queued paste of ${text.length} characters: the agent never became ready to take it (state ${session.state})`); },
    reopenDetection: () => session._resetDetectionSources({ quiet: false }),
    startPort: {
      ...agentStartPortOf(session),
      adapter: () => session._adapter,
      dangerouslySkipPermissions: () => session.dangerouslySkipPermissions,
      extraArgs: () => session._extraClaudeArgs,
      armTitleGate: () => session._armTitleGateForStart(),
      noteLaunchEnv: (env) => session._noteLoginPromptKindFor(env),
      planLaunchPrompt: (env, resumePrompt) => session._planTerminalLaunchPrompt(env, resumePrompt),
      writeRecordingHeader: ({ cols, rows }) => {
        if (session._recorder) session._recorder.writeHeader({ agent: session.agentId, hooksInjected: session._hooks.hasInjection(), cols, rows });
      },
      superviseLaunchPrompt: (launchPrompt) => {
        session._deliverPtyInitialPrompt(launchPrompt);
        session._armResumeNoteFallback();
        session._armPromptSupervisionLine();
      },
    },
  });
}

function createConversationDriver(launch: Extract<SessionDriverChoice, { kind: "acp" }>, session: DriverSession): SessionDriver {
  return createAcpDriver({
    clientName: "glimmervoid",
    clientVersion: launch.clientVersion,
    mcpServers: launch.mcpServers,
    killTree: (pid, scopeUnit) => {
      session._reaper.kill(pid);
      if (scopeUnit !== null) session._reaper.killReap = session._reaper.reapTreeOnce(pid, scopeUnit);
    },
    agentId: session.agentId,
    saneYolo: () => {
      const tool = session._hookTools.find((candidate) => candidate.id === "saneYolo");
      return tool === undefined ? null : { tool, homeDir: saneYoloHomeDir() };
    },
    onSaneYoloCoverageChange: (isCovered) => { session._hooks.setSaneYoloActive(isCovered); },
    startPort: {
      ...agentStartPortOf(session),
      command: launch.command,
      releaseOpenAsks: () => {
        session._cancelDriverAsks();
        session._approvals.releaseAll();
      },
      startNewTurn: () => {
        session._acpTurn = { ...ACP_TURN_AT_START, turnNumber: session._acpTurn.turnNumber + 1 };
        session._resumeCapture = "active";
      },
      resumeSessionId: () => session._resumeSessionId,
      loadFallback: () => session._acpLoadFallback,
      setLoadFallback: (loadFallback) => { session._acpLoadFallback = loadFallback; },
      modelSelection: () => session._agentSetup,
      holdLaunchPrompt: (launchPrompt) => { session._pendingAcpLaunchPrompt = launchPrompt; },
      noteAdapterDownload: (noticeText) => {
        const notice: AdapterDownloadNotice = { text: noticeText };
        session.emit(ADAPTER_DOWNLOAD_NOTICE_EVENT, notice);
      },
    },
  });
}

function createSessionDriver(choice: SessionDriverChoice, session: DriverSession, terminalOptions: TerminalDriverOptions): InputReadySessionDriver {
  if (choice.kind === "pty") return createTerminalDriver(session, terminalOptions);
  if (choice.kind === "stopped") return withInputReadyCondition(createStoppedDriver(), session);
  return withInputReadyCondition(createConversationDriver(choice, session), session);
}

export { createSessionDriver };
