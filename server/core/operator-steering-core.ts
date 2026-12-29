import { STEERING_MAX_LIMIT } from '../../shared/contracts/agent-spawn.ts';
import { TraceRecord } from '../../shared/contracts/trace.ts';
import { opensOperatorTurn } from '../../shared/trace-turn.ts';
import type { OptionSpec } from './cli-spec-core.ts';

const PROMPT_MARKER = '"kind":"prompt"';
const STEERING_TRACE_CHUNK_BYTES = 512 * 1024;

const STEERING_COMMAND_HELP = Object.freeze({
  whenToUse: "Use it in a spawned session to read the operator's verbatim prompts from the root session",
  usage: 'steering [--since <index>] [--limit <count>]',
  options: [
    { name: 'since', type: 'string', valueName: 'index', summary: 'Return prompts after this 1-based prompt index' },
    { name: 'limit', type: 'string', valueName: 'count', summary: `Maximum prompts to return (up to ${STEERING_MAX_LIMIT})` },
  ] as readonly OptionSpec[],
  summary: "Read the root session's verbatim operator prompts in order, separate from any parent-written brief",
  missingArgumentHint: null,
});

interface OperatorPromptEntry {
  index: number;
  ts: number;
  text: string;
}

interface SteeringWindow {
  prompts: OperatorPromptEntry[];
  total: number;
  truncated: boolean;
}

function parseOperatorPromptLine(line: string): { ts: number; text: string } | null {
  if (!line.includes(PROMPT_MARKER)) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = TraceRecord.safeParse(parsedJson);
  if (!parsed.success || parsed.data.kind !== 'prompt' || !opensOperatorTurn(parsed.data)) return null;
  const text = parsed.data.text.trim();
  if (!text) return null;
  return { ts: parsed.data.ts, text };
}

function createOperatorPromptStreamExtractor() {
  const entries: OperatorPromptEntry[] = [];
  let carry = '';

  function consumeLine(line: string): void {
    const prompt = parseOperatorPromptLine(line);
    if (!prompt) return;
    entries.push({ index: entries.length + 1, ts: prompt.ts, text: prompt.text });
  }

  function push(chunk: string): void {
    const combined = carry + chunk;
    let start = 0;
    for (let nl = combined.indexOf('\n', start); nl !== -1; nl = combined.indexOf('\n', start)) {
      consumeLine(combined.slice(start, nl));
      start = nl + 1;
    }
    carry = combined.slice(start);
  }

  function finish(): OperatorPromptEntry[] {
    if (carry.length > 0) {
      consumeLine(carry);
      carry = '';
    }
    return entries;
  }

  return { push, finish };
}

function selectSteeringWindow(
  prompts: readonly OperatorPromptEntry[],
  { sinceIndex, limit = STEERING_MAX_LIMIT }: { sinceIndex?: number; limit?: number } = {},
): SteeringWindow {
  const cappedLimit = Math.max(1, Math.min(STEERING_MAX_LIMIT, limit));
  const total = prompts.length;
  if (sinceIndex !== undefined) {
    const after = prompts.filter((entry) => entry.index > sinceIndex);
    const sliced = after.slice(0, cappedLimit);
    return { prompts: sliced, total, truncated: after.length > sliced.length };
  }
  const sliced = prompts.slice(-cappedLimit);
  return { prompts: sliced, total, truncated: total > sliced.length };
}

function parseCliCountOption(rawValue: string | boolean | undefined): unknown {
  if (rawValue === undefined) return undefined;
  if (typeof rawValue === 'string' && /^\d+$/.test(rawValue)) return Number(rawValue);
  return rawValue;
}

function parseSteeringCliValues(values: Record<string, string | boolean | undefined>): Record<string, unknown> {
  const sinceIndex = parseCliCountOption(values.since);
  const limit = parseCliCountOption(values.limit);
  return { ...(sinceIndex !== undefined ? { sinceIndex } : {}), ...(limit !== undefined ? { limit } : {}) };
}

export {
  STEERING_COMMAND_HELP,
  STEERING_TRACE_CHUNK_BYTES,
  createOperatorPromptStreamExtractor,
  parseSteeringCliValues,
  selectSteeringWindow,
};
export type { OperatorPromptEntry };
