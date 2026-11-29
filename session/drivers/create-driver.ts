import { saneYoloHomeDir } from "../../server/hook-tools.ts";
import type { ScreenKeeperFactory } from "../screen-keeper.ts";
import type { Session } from "../sessions.ts";
import { createAcpDriver } from "./acp-driver.ts";
import { NO_TERMINAL_MEMBERS } from "./driver.ts";
import type { SessionDriver, SessionDriverChoice } from "./driver.ts";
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
  | "_inputReadyCondition"
  | "_noteInputReady"
  | "_noteOutput"
  | "_feedTitle"
  | "isBetweenTurns"
  | "write"
  | "start"
  | "restart"
  | "kill"
  | "on"
  | "off"
>;

interface TerminalDriverOptions {
  spawn: PtySpawn | null;
  replayBufferKB: number;
  screenKeeperFactory: ScreenKeeperFactory | null;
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

function createTerminalDriver(session: DriverSession, terminalOptions: TerminalDriverOptions): SessionDriver {
  return createPtyDriver({
    sessionId: session.id,
    spawn: terminalOptions.spawn,
    platform: () => session._platform,
    inputReadyCondition: () => session._inputReadyCondition(),
    isInputReady: () => session._startupSignals.has("ready"),
    noteInputReady: () => session._noteInputReady(),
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

function createSessionDriver(choice: SessionDriverChoice, session: DriverSession, terminalOptions: TerminalDriverOptions): SessionDriver {
  if (choice.kind === "pty") return createTerminalDriver(session, terminalOptions);
  if (choice.kind === "stopped") return createStoppedDriver();
  return createConversationDriver(choice, session);
}

export { createSessionDriver };
