import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const RECORDINGS_DIR = path.join(import.meta.dirname, '..', '..', 'harness', 'acp-spike', 'recordings');
const FIXTURES_DIR = path.join(import.meta.dirname, '..', 'fixtures');
const MADE_UP_PLAN_NAME = 'Example Plan';
const PLAN_TIER_VALUE = /\\*"plan_tier\\*"\s*:\s*\\*"((?:[^"\\]|\\[^"])*)\\*"/g;
const RFC_2606_EXAMPLE_DOMAIN = /@(?:[A-Za-z0-9-]+\.)*example\.(?:com|net|org)$/;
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

test('test fixtures hold no real account plan and no email address outside the RFC 2606 example domains', () => {
  const fixtures = recordingPaths(FIXTURES_DIR);
  assert.ok(fixtures.length > 0, `no fixtures found under ${FIXTURES_DIR}`);
  const leaks: string[] = [];
  for (const fixturePath of fixtures) {
    const text = readFileSync(fixturePath, 'utf8');
    const relativePath = path.relative(FIXTURES_DIR, fixturePath);
    const emails = [...text.matchAll(new RegExp(EMAIL_SHAPE, 'g'))].map(([email]) => email);
    if (emails.some((email) => !RFC_2606_EXAMPLE_DOMAIN.test(email))) leaks.push(`${relativePath}: email-shaped string`);
    const planNames = [...text.matchAll(PLAN_TIER_VALUE)].map(([, planName]) => planName);
    if (planNames.some((planName) => planName !== MADE_UP_PLAN_NAME)) leaks.push(`${relativePath}: plan_tier other than ${MADE_UP_PLAN_NAME}`);
  }
  assert.deepEqual(leaks, [], `fixtures are public: replace these with made-up values: ${leaks.join('; ')}`);
});
