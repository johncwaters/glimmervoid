import { AGENT_ATTENTION_PROMPT_KIND, CHECK_TERMINAL_PROMPT_KIND, LOGIN_PROMPT_KINDS, RATE_LIMIT_PROMPT_KIND, STATES } from "../shared/states.ts";
import type { SessionState } from "../shared/states.ts";
import { unrefTimer } from "../shared/timer-deps.ts";
import type { ChatOutbox, TerminalHold } from "./chat-outbox.ts";
import { isOperatorKeystroke, isPromptSubmit, LONE_ESCAPE } from "./core/waiting-input-core.ts";
import type { SessionOutput } from "./session-output.ts";

const STOPPABLE_STATES: ReadonlySet<SessionState> = new Set([STATES.RUNNING, STATES.WAITING]);
const ENDED_TURN_PROMPT_KINDS: ReadonlySet<string | null> = new Set([CHECK_TERMINAL_PROMPT_KIND, RATE_LIMIT_PROMPT_KIND, ...LOGIN_PROMPT_KINDS]);
const OPEN_INPUT_PROMPT_KINDS: ReadonlySet<string | null> = new Set([CHECK_TERMINAL_PROMPT_KIND, RATE_LIMIT_PROMPT_KIND, AGENT_ATTENTION_PROMPT_KIND]);
const BETWEEN_TURN_STATES: ReadonlySet<SessionState> = new Set([STATES.IDLE, STATES.COMPLETE]);
const CTRL_C = "\x03";
const STOP_RELEASE_MS = 5_000;
const TYPING_PAUSE_MS = 3_000;
const STOP_BACKGROUND_WORK_TEXT = "Stop every background task and subagent you started, then end your turn.";

interface TerminalComposerPort {
  state(): SessionState;
  isTurnEndHeldForBackgroundWork(): boolean;
  isAcpPromptOpen(): boolean;
  output(): SessionOutput | undefined;
  pendingPromptKind(): string | null;
  outbox(): ChatOutbox;
  interruptAcp(): void;
  write(text: string): void;
  noteOperatorInput(input: string): void;
  emitStopping(isStopping: boolean): void;
}

function createTerminalComposer(port: TerminalComposerPort) {
  let stopReleaseTimer: NodeJS.Timeout | null = null;
  let typingPauseTimer: NodeJS.Timeout | null = null;
  let isWritingStop = false;
  let stateBeforeWaiting: SessionState | null = null;

  function endStopping(): void {
    if (stopReleaseTimer === null) return;
    clearTimeout(stopReleaseTimer);
    stopReleaseTimer = null;
    port.emitStopping(false);
  }

  function isWaitingAfterTurn(): boolean {
    if (port.state() !== STATES.WAITING) return false;
    if (ENDED_TURN_PROMPT_KINDS.has(port.pendingPromptKind())) return true;
    return port.pendingPromptKind() === AGENT_ATTENTION_PROMPT_KIND && stateBeforeWaiting !== null && BETWEEN_TURN_STATES.has(stateBeforeWaiting);
  }

  function interruptTerminal(): void {
    if (stopReleaseTimer !== null || !STOPPABLE_STATES.has(port.state())) return;
    if (isWaitingAfterTurn()) return;
    stopReleaseTimer = unrefTimer(setTimeout(endStopping, STOP_RELEASE_MS));
    port.emitStopping(true);
    port.write(LONE_ESCAPE);
    isWritingStop = true;
    port.noteOperatorInput(LONE_ESCAPE);
    isWritingStop = false;
  }

  function stopFromChat(sendNextEntryId?: string): void {
    const isTurnEndHeldForBackgroundWork = port.isTurnEndHeldForBackgroundWork();
    if (sendNextEntryId !== undefined) {
      const isTurnRunning = port.state() === STATES.RUNNING || isTurnEndHeldForBackgroundWork || (!port.output() && port.isAcpPromptOpen());
      if (!isTurnRunning || !port.outbox().sendNext(sendNextEntryId)) return;
      if (isTurnEndHeldForBackgroundWork) {
        port.outbox().drain();
        return;
      }
    }
    if (isTurnEndHeldForBackgroundWork) {
      const isStopAlreadyAsked = port.outbox().entries().some((entry) => entry.origin === "stop-background" && entry.state !== "failed");
      if (!isStopAlreadyAsked) port.outbox().queue(STOP_BACKGROUND_WORK_TEXT, [], "stop-background");
      return;
    }
    if (!port.output()) {
      port.interruptAcp();
      return;
    }
    interruptTerminal();
  }

  function isInputOpen(): boolean {
    if (port.state() === STATES.RUNNING) return port.output()?.canEnterSendInput() ?? true;
    if (port.state() !== STATES.WAITING) return true;
    return OPEN_INPUT_PROMPT_KINDS.has(port.pendingPromptKind());
  }

  function drainOnceTypingPauses(): void {
    if (typingPauseTimer !== null) clearTimeout(typingPauseTimer);
    typingPauseTimer = unrefTimer(setTimeout(() => {
      typingPauseTimer = null;
      port.outbox().drain();
    }, TYPING_PAUSE_MS));
  }

  function noteInput(input: string): void {
    if (isWritingStop || !isOperatorKeystroke(input)) return;
    const output = port.output();
    output?.noteInputText(input);
    if (isInputOpen()) output?.noteOperatorKeystrokes(input);
    drainOnceTypingPauses();
  }

  function noteWritten(text: string): void {
    const isClear = text === CTRL_C && (port.state() !== STATES.RUNNING || port.isTurnEndHeldForBackgroundWork());
    if (isInputOpen() && (isClear || isPromptSubmit(text))) port.output()?.forgetUnsubmittedComposerPaste();
  }

  function terminalHold(): TerminalHold | null {
    const output = port.output();
    if (!output) return null;
    if (output.holdsUnsentServerText()) return "unsent-prompt";
    return typingPauseTimer !== null ? "typing" : null;
  }

  function noteDialogs(from: SessionState, to: SessionState): void {
    if (to === STATES.WAITING) stateBeforeWaiting = from;
    if (BETWEEN_TURN_STATES.has(to)) port.output()?.noteDialog("none");
    if (to === STATES.WAITING && !OPEN_INPUT_PROMPT_KINDS.has(port.pendingPromptKind())) port.output()?.noteDialog("seen");
  }

  function noteStateChange(from: SessionState, to: SessionState): void {
    noteDialogs(from, to);
    if (STOPPABLE_STATES.has(from) && !STOPPABLE_STATES.has(to)) endStopping();
  }

  return {
    stopFromChat,
    noteInput,
    noteWritten,
    noteDraft: drainOnceTypingPauses,
    terminalHold,
    noteStateChange,
    isStopping: () => stopReleaseTimer !== null,
    dispose: () => {
      endStopping();
      if (typingPauseTimer !== null) clearTimeout(typingPauseTimer);
      typingPauseTimer = null;
    },
  };
}

type TerminalComposer = ReturnType<typeof createTerminalComposer>;

export { createTerminalComposer };
export type { TerminalComposer };
