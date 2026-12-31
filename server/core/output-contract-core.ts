import type { z } from 'zod';

import { isRecord } from '../../shared/coerce.ts';
import { compileStoredOutputContract, OUTPUT_CONTRACT_DIALECT } from '../../shared/contracts/agent-spawn.ts';
import type { OutputContract } from '../../shared/contracts/agent-spawn.ts';
import { CHILD_MESSAGE_LIMITS } from '../../shared/contracts/machines.ts';
import type { StoredOutputContract } from '../../shared/contracts/spawned-children.ts';
import { errorMessage } from '../../shared/text.ts';

const MAX_REPORTED_ISSUES = 8;
const MAX_REPLY_DEPTH = 64;
const MAX_REPLY_VALUES = 2048;
const MAX_REPLY_OBJECT_KEYS = 256;
const FORBIDDEN_REPLY_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const compiledByContract = new WeakMap<StoredOutputContract, z.ZodType>();

function compiledContractFor(contract: StoredOutputContract): { ok: true; compiled: z.ZodType } | { ok: false; error: string } {
  const cached = compiledByContract.get(contract);
  if (cached !== undefined) return { ok: true, compiled: cached };
  const compiled = compileStoredOutputContract(contract.schema, contract.target);
  if (!compiled.ok) return compiled;
  compiledByContract.set(contract, compiled.compiled);
  return { ok: true, compiled: compiled.compiled };
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '$';
  return path.reduce<string>((pointer, segment) => (
    typeof segment === 'number' ? `${pointer}[${segment}]` : `${pointer}.${String(segment)}`
  ), '$');
}

interface SanitizeFrame {
  sourceValue: unknown;
  depth: number;
  assign: (sanitizedValue: unknown) => void;
}

function sanitizeParsedReply(rootValue: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  let sanitizedRoot: unknown = null;
  const pendingFrames: SanitizeFrame[] = [{ sourceValue: rootValue, depth: 0, assign: (value) => { sanitizedRoot = value; } }];
  let visitedValues = 0;

  while (pendingFrames.length > 0) {
    const frame = pendingFrames.pop();
    if (frame === undefined) break;
    visitedValues += 1;
    if (visitedValues > MAX_REPLY_VALUES) return { ok: false, error: `output does not match outputContract: JSON exceeds ${MAX_REPLY_VALUES} values` };
    if (frame.depth > MAX_REPLY_DEPTH) return { ok: false, error: `output does not match outputContract: JSON nesting depth exceeds ${MAX_REPLY_DEPTH}` };

    if (Array.isArray(frame.sourceValue)) {
      const targetArray: unknown[] = new Array(frame.sourceValue.length);
      frame.assign(targetArray);
      for (let index = frame.sourceValue.length - 1; index >= 0; index -= 1) {
        pendingFrames.push({ sourceValue: frame.sourceValue[index], depth: frame.depth + 1, assign: (child) => { targetArray[index] = child; } });
      }
      continue;
    }

    if (!isRecord(frame.sourceValue)) {
      if (typeof frame.sourceValue === 'number' && !Number.isFinite(frame.sourceValue)) {
        return { ok: false, error: 'output does not match outputContract: JSON numbers must be finite' };
      }
      frame.assign(frame.sourceValue);
      continue;
    }

    const nullProtoRecord = Object.create(null) as Record<string, unknown>;
    frame.assign(nullProtoRecord);
    const entries = Object.entries(frame.sourceValue);
    if (entries.length > MAX_REPLY_OBJECT_KEYS) {
      return { ok: false, error: `output does not match outputContract: JSON object exceeds ${MAX_REPLY_OBJECT_KEYS} keys` };
    }
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [propertyKey, propertyValue] = entries[index];
      if (FORBIDDEN_REPLY_KEYS.has(propertyKey)) return { ok: false, error: `output does not match outputContract: forbidden property "${propertyKey}"` };
      pendingFrames.push({ sourceValue: propertyValue, depth: frame.depth + 1, assign: (child) => { nullProtoRecord[propertyKey] = child; } });
    }
  }
  return { ok: true, value: sanitizedRoot };
}

export function storedOutputContractOf(schema: OutputContract | undefined): StoredOutputContract | undefined {
  return schema === undefined ? undefined : { target: OUTPUT_CONTRACT_DIALECT, schema };
}

export function validateChildReplyAgainstContract(contract: StoredOutputContract, rawText: string): { ok: true; canonicalText: string } | { ok: false; error: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'output does not match outputContract: $ must be valid JSON. Send raw JSON matching the schema without markdown fences.' };
  }
  const sanitized = sanitizeParsedReply(parsedJson);
  if (!sanitized.ok) return sanitized;
  const compiled = compiledContractFor(contract);
  if (!compiled.ok) return { ok: false, error: `outputContract is invalid: ${compiled.error}` };
  let checked: z.ZodSafeParseResult<unknown>;
  try {
    checked = compiled.compiled.safeParse(sanitized.value);
  } catch (parseError) {
    return { ok: false, error: `output does not match outputContract: ${errorMessage(parseError)}` };
  }
  if (checked.success) {
    const canonicalText = JSON.stringify(checked.data);
    if (canonicalText.length > CHILD_MESSAGE_LIMITS.textChars) {
      return { ok: false, error: `output does not match outputContract: canonical JSON exceeds ${CHILD_MESSAGE_LIMITS.textChars} characters` };
    }
    return { ok: true, canonicalText };
  }
  const details = checked.error.issues
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`)
    .join('; ');
  const overflow = checked.error.issues.length > MAX_REPORTED_ISSUES ? ` (+${checked.error.issues.length - MAX_REPORTED_ISSUES} more)` : '';
  return { ok: false, error: `output does not match outputContract: ${details}${overflow}` };
}

export function formatOutputContractBrief(schema: OutputContract): string {
  return [
    'Output contract (required): your message to your parent via session send (glimmervoid send) must be a single raw JSON value (no markdown fences or surrounding prose) matching this JSON Schema:',
    JSON.stringify(schema),
  ].join('\n');
}
