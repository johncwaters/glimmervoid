import { withoutTerminalEscapes } from "../../shared/terminal-text.ts";
import type { ExitSignal } from "./exit-transition.ts";

const EARLY_EXIT_WINDOW_MS = 30_000;
const EXIT_OUTPUT_TAIL_LINES = 12;
const EXIT_OUTPUT_TAIL_CHARS = 2_000;
const EXIT_OUTPUT_READ_CHARS = 16_000;

interface AgentExit {
  agentId: string;
  aliveMs: number;
  exitCode: number;
  signal: ExitSignal;
  wasStopRequested: boolean;
  output: string;
}

function outputTailOf(output: string): string {
  const visibleLines = withoutTerminalEscapes(output)
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = visibleLines.slice(-EXIT_OUTPUT_TAIL_LINES).join(" | ");
  return tail.length > EXIT_OUTPUT_TAIL_CHARS ? tail.slice(-EXIT_OUTPUT_TAIL_CHARS) : tail;
}

function describeEarlyExit({ agentId, aliveMs, exitCode, signal, wasStopRequested, output }: AgentExit): string | null {
  if (wasStopRequested) return null;
  if (aliveMs > EARLY_EXIT_WINDOW_MS) return null;
  if (exitCode === 0 && !signal) return null;
  const tail = outputTailOf(output);
  const outputText = tail ? `output tail: ${tail}` : "no output";
  return `${agentId} exited on its own ${aliveMs} ms after launch: exit code ${exitCode}, signal ${signal ?? 0}; ${outputText}`;
}

export { describeEarlyExit, EXIT_OUTPUT_READ_CHARS };
