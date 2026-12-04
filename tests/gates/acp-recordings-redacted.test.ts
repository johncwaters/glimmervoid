import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const RECORDINGS_DIR = path.join(import.meta.dirname, '..', '..', 'harness', 'acp-spike', 'recordings');
const ACCOUNT_PLACEHOLDER = '<redacted:account>';
const EMAIL_SHAPE = /(?:[A-Za-z0-9._%+-]|<[a-z:]+>)+@(?:[A-Za-z0-9-]+|<[a-z:]+>)(?:\.(?:[A-Za-z0-9-]+|<[a-z:]+>))*\.[A-Za-z]{2,}/;

function recordingPaths(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return recordingPaths(entryPath);
    return entryPath.endsWith('.jsonl') || entryPath.endsWith('.json') ? [entryPath] : [];
  });
}

function parsedDocuments(recordingPath: string, text: string): unknown[] {
  if (recordingPath.endsWith('.json')) return [JSON.parse(text)];
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function parsedJsonContainer(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function unredactedTierFields(value: unknown): string[] {
  if (typeof value === 'string') return unredactedTierFields(parsedJsonContainer(value));
  if (Array.isArray(value)) return value.flatMap(unredactedTierFields);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const nested = unredactedTierFields(child);
    if (key !== 'tier' || child === null || typeof child !== 'object' || Array.isArray(child)) return nested;
    const tierFields = child as Record<string, unknown>;
    const leakedFields = ['name', 'id'].filter((field) => field in tierFields && tierFields[field] !== ACCOUNT_PLACEHOLDER);
    return [...leakedFields.map((field) => `tier.${field}`), ...nested];
  });
}

test('ACP spike recordings hold no account tier name or id and no email address', () => {
  const recordings = recordingPaths(RECORDINGS_DIR);
  assert.ok(recordings.length > 0, `no recordings found under ${RECORDINGS_DIR}`);
  const leaks: string[] = [];
  for (const recordingPath of recordings) {
    const text = readFileSync(recordingPath, 'utf8');
    const relativePath = path.relative(RECORDINGS_DIR, recordingPath);
    if (EMAIL_SHAPE.test(text)) leaks.push(`${relativePath}: email-shaped string`);
    const leakedFields = parsedDocuments(recordingPath, text).flatMap(unredactedTierFields);
    if (leakedFields.length > 0) leaks.push(`${relativePath}: unredacted ${[...new Set(leakedFields)].join(', ')}`);
  }
  assert.deepEqual(leaks, [], `recordings are public: redact these with redact() in harness/acp-spike/acp-client.ts: ${leaks.join('; ')}`);
});
