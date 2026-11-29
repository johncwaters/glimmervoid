import { saneYoloHomeDir } from "../../server/hook-tools.ts";
import type { InputReadyCondition } from "../core/input-ready-core.ts";
import type { ScreenKeeperFactory } from "../screen-keeper.ts";
import type { Session } from "../sessions.ts";
import { createAcpDriver } from "./acp-driver.ts";
import { NO_TERMINAL_MEMBERS } from "./driver.ts";
import type { InputReadySessionDriver, SessionDriver, SessionDriverChoice } from "./driver.ts";
import { createPtyDriver } from "./pty-driver.ts";
import type { PtySpawn } from "./pty-driver.ts";

type DriverSession = Pick<
  Session,
  | "id"
  | "name"
  | "state"
  | "agentId"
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

function createStoppedDriver(): SessionDriver {
  return {
    hasTerminal: false,
    pid: null,
    scopeUnit: null,
    isLive: false,
    start() {},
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
    write: (text) => session.write(text),
    start: () => { session.start(); },
    restart: () => { session.restart(); },
    on: (event, listener) => { session.on(event, listener); },
    off: (event, listener) => { session.off(event, listener); },
    screenKeeperFactory: terminalOptions.screenKeeperFactory,
    onPasteExpired: (text) => { console.warn(`[session:${session.name}] dropped a queued paste of ${text.length} characters: the agent never became ready to take it (state ${session.state})`); },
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
  });
}

function createSessionDriver(choice: SessionDriverChoice, session: DriverSession, terminalOptions: TerminalDriverOptions): InputReadySessionDriver {
  if (choice.kind === "pty") return createTerminalDriver(session, terminalOptions);
  if (choice.kind === "stopped") return withInputReadyCondition(createStoppedDriver(), session);
  return withInputReadyCondition(createConversationDriver(choice, session), session);
}

export { createSessionDriver };
