import { hashSteeringPromptText } from '../../session/core/input-delivery-core.ts';
import { STEERING_MAX_LIMIT } from '../../shared/contracts/agent-spawn.ts';
import type { OperatorMessageSelector } from '../../shared/contracts/agent-spawn.ts';
import { TraceRecord } from '../../shared/contracts/trace.ts';
import { isGlimmervoidSyntheticPrompt } from '../../shared/glimmervoid-lines.ts';
import { opensOperatorTurn, parseTypedSlashCommand } from '../../shared/trace-turn.ts';
import type { OptionSpec } from './cli-spec-core.ts';

const PROMPT_MARKER = '"kind":"prompt"';
const EXPANSION_MARKER = '"kind":"expansion"';
const SYSTEM_DELIVERY_MARKER = '"kind":"system_delivery"';
const SYSTEM_DELIVERY_BACKWARD_SKEW_MS = 5_000;
const STEERING_TRACE_CHUNK_BYTES = 512 * 1024;
const MAX_ASSEMBLED_BRIEF_CHARS = 20_000;

const GITHUB_SEGMENT = '[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?';
const PR_URL_PATTERN = new RegExp(`^https:\\/\\/github\\.com\\/${GITHUB_SEGMENT}\\/${GITHUB_SEGMENT}\\/(?:pull|issues)\\/\\d+(?:\\/files)?(?:#[^\\s]+)?$`);
const PR_SHORTHAND_PATTERN = new RegExp(`^${GITHUB_SEGMENT}\\/${GITHUB_SEGMENT}#\\d+$`);
const SKILL_REF_PATTERN = /^skill:[a-z0-9][a-z0-9-]{0,63}$/;
const GIT_SHA_RANGE_PATTERN = /^[0-9a-f]{7,40}(?:\.{2,3}[0-9a-f]{7,40})?$/i;
const GIT_REF_ENDPOINT = '[A-Za-z0-9](?:[A-Za-z0-9_./~^-]*[A-Za-z0-9_~^-])?';
const GIT_REF_RANGE_PATTERN = new RegExp(`^(${GIT_REF_ENDPOINT})\\.{2,3}(${GIT_REF_ENDPOINT})$`);
const RELATIVE_FILE_PATH_PATTERN = /^[A-Za-z0-9._@][A-Za-z0-9._@/-]*(?::\d+(?:-\d+)?)?$/;

type DelegationRefKind = 'pr-url' | 'git-range' | 'file-path' | 'skill';

const DELEGATION_CLI_OPTIONS: readonly OptionSpec[] = Object.freeze([
  { name: 'operator-messages', type: 'string', valueName: 'list', summary: 'Comma-separated root operator prompt indices (1-based or "latest") to forward verbatim' },
  { name: 'ref', type: 'string', valueName: 'list', summary: 'Comma-separated typed refs (GitHub PR/issue URL, owner/repo#n, git range, file path, or skill:<name>)' },
]);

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
  truncated?: true;
}

interface RawPromptCandidate {
  ts: number;
  text: string;
  hash: string;
  truncated?: true;
}

type ParsedSteeringLine =
  | { kind: 'system_delivery'; textHash: string; ts: number }
  | { kind: 'prompt'; candidate: RawPromptCandidate };

interface SteeringWindow {
  prompts: OperatorPromptEntry[];
  total: number;
  truncated: boolean;
}

function extractTypedSlashCommand(text: string): string | null {
  const command = parseTypedSlashCommand(text);
  if (!command) return null;
  return command.args ? `${command.name} ${command.args}` : command.name;
}

function parseSteeringLine(line: string): ParsedSteeringLine | null {
  const hasMarker = line.includes(PROMPT_MARKER) || line.includes(EXPANSION_MARKER) || line.includes(SYSTEM_DELIVERY_MARKER);
  if (!hasMarker) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = TraceRecord.safeParse(parsedJson);
  if (!parsed.success) return null;
  if (parsed.data.kind === 'system_delivery') return { kind: 'system_delivery', textHash: parsed.data.textHash, ts: parsed.data.ts };
  if (!opensOperatorTurn(parsed.data)) return null;
  if (parsed.data.kind === 'prompt') {
    const text = parsed.data.text.trim();
    if (!text || isGlimmervoidSyntheticPrompt(text)) return null;
    return {
      kind: 'prompt',
      candidate: { ts: parsed.data.ts, text, hash: hashSteeringPromptText(text), ...(parsed.data.truncated === true ? { truncated: true as const } : {}) },
    };
  }
  if (parsed.data.kind === 'expansion') {
    const command = extractTypedSlashCommand(parsed.data.text);
    if (!command) return null;
    return {
      kind: 'prompt',
      candidate: { ts: parsed.data.ts, text: command, hash: hashSteeringPromptText(command), ...(parsed.data.truncated === true ? { truncated: true as const } : {}) },
    };
  }
  return null;
}

function findClosestMatchingCandidate(
  candidates: readonly RawPromptCandidate[],
  suppressed: ReadonlySet<number>,
  textHash: string,
  deliveryTs: number,
): number {
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestIsAfter = false;
  for (let index = 0; index < candidates.length; index += 1) {
    if (suppressed.has(index)) continue;
    const candidate = candidates[index];
    if (!candidate || candidate.hash !== textHash) continue;
    if (candidate.ts < deliveryTs - SYSTEM_DELIVERY_BACKWARD_SKEW_MS) continue;
    const distance = Math.abs(candidate.ts - deliveryTs);
    const isAfter = candidate.ts >= deliveryTs;
    if (distance < bestDistance || (distance === bestDistance && isAfter && !bestIsAfter)) {
      bestIndex = index;
      bestDistance = distance;
      bestIsAfter = isAfter;
    }
  }
  return bestIndex;
}

function createOperatorPromptStreamExtractor() {
  const candidates: RawPromptCandidate[] = [];
  const systemDeliveries: Array<{ textHash: string; ts: number }> = [];
  let carry = '';

  function consumeLine(line: string): void {
    const parsed = parseSteeringLine(line);
    if (!parsed) return;
    if (parsed.kind === 'system_delivery') {
      systemDeliveries.push({ textHash: parsed.textHash, ts: parsed.ts });
      return;
    }
    candidates.push(parsed.candidate);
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
    const suppressed = new Set<number>();
    for (const delivery of systemDeliveries) {
      const matchedIndex = findClosestMatchingCandidate(candidates, suppressed, delivery.textHash, delivery.ts);
      if (matchedIndex !== -1) suppressed.add(matchedIndex);
    }
    const entries: OperatorPromptEntry[] = [];
    for (let index = 0; index < candidates.length; index += 1) {
      if (suppressed.has(index)) continue;
      const candidate = candidates[index];
      if (!candidate) continue;
      entries.push({
        index: entries.length + 1,
        ts: candidate.ts,
        text: candidate.text,
        ...(candidate.truncated === true ? { truncated: true as const } : {}),
      });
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

function classifyDelegationRef(rawRef: string): DelegationRefKind | null {
  const ref = rawRef.trim();
  if (!ref || /\s/.test(ref)) return null;
  if (PR_URL_PATTERN.test(ref) || PR_SHORTHAND_PATTERN.test(ref)) return 'pr-url';
  if (SKILL_REF_PATTERN.test(ref)) return 'skill';
  if (GIT_SHA_RANGE_PATTERN.test(ref)) return 'git-range';
  const gitRangeMatch = !ref.includes('....') ? GIT_REF_RANGE_PATTERN.exec(ref) : null;
  if (gitRangeMatch && !gitRangeMatch[1].includes('..') && !gitRangeMatch[2].includes('..')) return 'git-range';
  const pathPart = ref.replace(/:\d+(?:-\d+)?$/, '');
  const segments = pathPart.split('/');
  if (RELATIVE_FILE_PATH_PATTERN.test(ref) && !segments.some((segment) => segment === '' || segment === '.' || segment.includes('..'))) return 'file-path';
  return null;
}

function validateDelegationRefs(refs: readonly string[]): { ok: true; refs: string[] } | { ok: false; error: string } {
  const normalized: string[] = [];
  for (const rawRef of refs) {
    const trimmed = rawRef.trim();
    if (classifyDelegationRef(trimmed) === null) {
      return {
        ok: false,
        error: `invalid ref "${trimmed}": expected a GitHub PR/issue URL, owner/repo#number, git commit/range, repo-relative file path, or skill:<name>`,
      };
    }
    normalized.push(trimmed);
  }
  return { ok: true, refs: normalized };
}

function resolvePromptSelectors(
  prompts: readonly OperatorPromptEntry[],
  selectors: readonly OperatorMessageSelector[],
): { ok: true; entries: OperatorPromptEntry[] } | { ok: false; error: string } {
  const seen = new Set<number>();
  const resolved: OperatorPromptEntry[] = [];
  for (const selector of selectors) {
    const found = selector === 'latest' ? prompts.at(-1) : prompts[selector - 1];
    if (!found) {
      const detail = selector === 'latest'
        ? 'operatorMessages requested "latest", but the root session has no recorded operator prompts yet'
        : `operatorMessages index ${selector} is out of range (root session has ${prompts.length} recorded operator prompts)`;
      return { ok: false, error: detail };
    }
    if (!seen.has(found.index)) {
      seen.add(found.index);
      resolved.push(found);
    }
  }
  return { ok: true, entries: resolved };
}

function buildDelegatedSections(
  prompts: readonly OperatorPromptEntry[],
  selectors: readonly OperatorMessageSelector[],
  refs: readonly string[],
  trimmedNote: string,
): { ok: true; sections: string[] } | { ok: false; error: string } {
  const sections: string[] = [];
  if (selectors.length > 0) {
    const resolved = resolvePromptSelectors(prompts, selectors);
    if (!resolved.ok) return resolved;
    for (const entry of resolved.entries) {
      const label = entry.truncated === true ? 'verbatim, truncated in trace' : 'verbatim';
      sections.push(`Operator prompt #${entry.index} (${label}):\n${entry.text}`);
    }
  }
  if (refs.length > 0) {
    const validated = validateDelegationRefs(refs);
    if (!validated.ok) return validated;
    sections.push(`Refs:\n${validated.refs.map((ref) => `- ${ref}`).join('\n')}`);
  }
  if (trimmedNote) sections.push(`Parent note:\n${trimmedNote}`);
  return { ok: true, sections };
}

function assembleDelegatedBrief(input: {
  prompts: readonly OperatorPromptEntry[];
  selectors?: readonly OperatorMessageSelector[];
  refs?: readonly string[];
  note?: string;
  maxChars?: number;
}): { ok: true; text: string } | { ok: false; error: string } {
  const { prompts, selectors = [], refs = [], note = '', maxChars = MAX_ASSEMBLED_BRIEF_CHARS } = input;
  const trimmedNote = note.trim();
  if (selectors.length === 0 && !trimmedNote) {
    return { ok: false, error: 'prompt or operatorMessages is required' };
  }
  if (selectors.length === 0 && refs.length === 0) return { ok: true, text: trimmedNote };
  const built = buildDelegatedSections(prompts, selectors, refs, trimmedNote);
  if (!built.ok) return built;
  const assembled = built.sections.join('\n\n');
  if (assembled.length > maxChars) {
    return { ok: false, error: `assembled delegated prompt is ${assembled.length} characters, past the ${maxChars} character limit` };
  }
  return { ok: true, text: assembled };
}

function parseDelegationCliValues(values: Record<string, string | boolean | undefined>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (typeof values['operator-messages'] === 'string') {
    fields.operatorMessages = values['operator-messages'].split(',').map((token) => token.trim()).filter((token) => token.length > 0).map((token) => {
      if (token === 'latest') return 'latest';
      return /^\d+$/.test(token) ? Number(token) : token;
    });
  }
  if (typeof values.ref === 'string') {
    fields.refs = values.ref.split(',').map((token) => token.trim()).filter((token) => token.length > 0);
  }
  return fields;
}

function buildSpawnCliBody(prompt: string, values: Record<string, string | boolean | undefined>): Record<string, unknown> | null {
  const delegation = parseDelegationCliValues(values);
  if (!prompt && delegation.operatorMessages === undefined) return null;
  return {
    ...(prompt ? { prompt } : {}),
    ...delegation,
    ...(typeof values.model === 'string' ? { model: values.model } : {}),
    ...(typeof values.effort === 'string' ? { effort: values.effort } : {}),
    ...(typeof values.done === 'string' ? { done: values.done.split(';').map((line) => line.trim()).filter((line) => line.length > 0) } : {}),
    ...(typeof values.account === 'string' ? { account: values.account } : {}),
    ...(typeof values.resume === 'string' ? { resume: values.resume } : {}),
    ...(values.chrome === true ? { chrome: true } : {}),
    ...(typeof values.machine === 'string' ? { machine: values.machine } : {}),
  };
}

function buildSendCliBody(positionals: readonly string[], values: Record<string, string | boolean | undefined>): Record<string, unknown> | null {
  const delegation = parseDelegationCliValues(values);
  const hasText = positionals.some((word) => word.trim().length > 0);
  if (!hasText && delegation.operatorMessages === undefined) return null;
  return {
    ...(hasText ? { words: [...positionals] } : {}),
    ...(typeof values.to === 'string' ? { to: values.to } : {}),
    ...delegation,
  };
}

export {
  DELEGATION_CLI_OPTIONS,
  STEERING_COMMAND_HELP,
  STEERING_TRACE_CHUNK_BYTES,
  assembleDelegatedBrief,
  buildSendCliBody,
  buildSpawnCliBody,
  createOperatorPromptStreamExtractor,
  parseSteeringCliValues,
  selectSteeringWindow,
};
export type { OperatorPromptEntry };
