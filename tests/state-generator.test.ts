import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  CONTINUITY_CASES_RELATIVE_PATH,
  generateStateAction,
  generateStateCollection,
  insertContinuityCaseStub,
  renderActionStubContinuityCase,
  renderActionTemplate,
  renderCollectionStubContinuityCase,
  renderCollectionTemplate,
} from '../scripts/state-generator.ts';
import { STATE_RATCHETS_RELATIVE_PATH, readCommittedStateRatchets } from '../scripts/state-inventory.ts';
import type { StateRatchetData } from '../scripts/state-inventory.ts';

const committedRatchets = readCommittedStateRatchets();
const FROZEN_TYPE = 'radar-issue-action';
const SAMPLE_PENDING_TYPE = committedRatchets.legacyMutatingActions.frozen.find((entry) => entry !== FROZEN_TYPE) as Parameters<typeof renderActionTemplate>[0];
const SAMPLE_PENDING_COLLECTION = committedRatchets.legacyCollections.frozen[0] as Parameters<typeof renderCollectionTemplate>[0];
const UNSENT_TYPE = committedRatchets.legacyMutatingActions.unsent[0] ?? '';

function createTempRepoRoot(): string {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-state-gen-'));
  const targetRatchets = path.join(scratchRoot, STATE_RATCHETS_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(targetRatchets), { recursive: true });
  const ratchets = readCommittedStateRatchets();
  ratchets.legacyMutatingActions.frozen = ratchets.legacyMutatingActions.frozen.filter((entry) => entry !== SAMPLE_PENDING_TYPE);
  ratchets.legacyMutatingActions.pending.push(SAMPLE_PENDING_TYPE);
  ratchets.legacyCollections.frozen = ratchets.legacyCollections.frozen.filter((entry) => entry !== SAMPLE_PENDING_COLLECTION);
  ratchets.legacyCollections.pending.push(SAMPLE_PENDING_COLLECTION);
  fs.writeFileSync(targetRatchets, `${JSON.stringify(ratchets, null, 2)}\n`);
  const sourceCases = path.join(import.meta.dirname, '..', CONTINUITY_CASES_RELATIVE_PATH);
  const targetCases = path.join(scratchRoot, CONTINUITY_CASES_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(targetCases), { recursive: true });
  fs.copyFileSync(sourceCases, targetCases);
  return scratchRoot;
}

test('state:new-action generates deterministic module, updates ratchets, writes failing stub continuity case, and refuses invalid or duplicate input', (testContext) => {
  const firstRoot = createTempRepoRoot();
  const secondRoot = createTempRepoRoot();
  testContext.after(() => {
    fs.rmSync(firstRoot, { recursive: true, force: true });
    fs.rmSync(secondRoot, { recursive: true, force: true });
  });

  const firstRun = generateStateAction(SAMPLE_PENDING_TYPE, firstRoot);
  const secondRun = generateStateAction(SAMPLE_PENDING_TYPE, secondRoot);
  assert.equal(firstRun.content, secondRun.content);
  assert.equal(firstRun.content, renderActionTemplate(SAMPLE_PENDING_TYPE));
  assert.equal(fs.readFileSync(firstRun.filePath, 'utf8'), firstRun.content);

  const firstCases = fs.readFileSync(path.join(firstRoot, CONTINUITY_CASES_RELATIVE_PATH), 'utf8');
  const secondCases = fs.readFileSync(path.join(secondRoot, CONTINUITY_CASES_RELATIVE_PATH), 'utf8');
  assert.equal(firstCases, secondCases);
  assert.equal(firstCases.includes(renderActionStubContinuityCase(SAMPLE_PENDING_TYPE)), true);
  assert.equal(firstCases.includes("    checks: ['C1', 'C2', 'C5'],"), true);
  assert.equal(firstCases.includes('    stub: true,'), true);

  const updatedRatchets = JSON.parse(
    fs.readFileSync(path.join(firstRoot, STATE_RATCHETS_RELATIVE_PATH), 'utf8'),
  ) as StateRatchetData;
  assert.equal(updatedRatchets.legacyMutatingActions.pending.includes(SAMPLE_PENDING_TYPE), false);

  assert.throws(() => generateStateAction(SAMPLE_PENDING_TYPE, firstRoot), /already exists/);
  assert.throws(() => generateStateAction('rename-session', firstRoot), /Continuity case "rename-session" already exists/);
  assert.throws(() => generateStateAction('whiteboard-op', firstRoot), /legacyMutatingActions\.excluded/);
  assert.throws(() => generateStateAction(UNSENT_TYPE, firstRoot), /legacyMutatingActions\.unsent/);
  assert.equal(fs.existsSync(path.join(firstRoot, 'public/state/actions/whiteboard-op.ts')), false);
  assert.throws(() => generateStateAction(FROZEN_TYPE, firstRoot), /legacyMutatingActions\.frozen/);
  assert.throws(() => generateStateAction('ping', firstRoot), /classified as "signal", not "mutating"/);
  assert.throws(() => generateStateAction('get-settings', firstRoot), /classified as "read", not "mutating"/);
  assert.throws(() => generateStateAction('does-not-exist', firstRoot), /Unknown client message type/);
  assert.throws(() => generateStateAction(undefined, firstRoot), /Missing client message type/);
});

test('state:new-collection generates deterministic module, updates ratchets, writes failing stub continuity case, and refuses invalid or duplicate input', (testContext) => {
  const firstRoot = createTempRepoRoot();
  const secondRoot = createTempRepoRoot();
  testContext.after(() => {
    fs.rmSync(firstRoot, { recursive: true, force: true });
    fs.rmSync(secondRoot, { recursive: true, force: true });
  });

  const firstRun = generateStateCollection(SAMPLE_PENDING_COLLECTION, firstRoot);
  const secondRun = generateStateCollection(SAMPLE_PENDING_COLLECTION, secondRoot);
  assert.equal(firstRun.content, secondRun.content);
  assert.equal(firstRun.content, renderCollectionTemplate(SAMPLE_PENDING_COLLECTION));
  assert.equal(fs.readFileSync(firstRun.filePath, 'utf8'), firstRun.content);

  const firstCases = fs.readFileSync(path.join(firstRoot, CONTINUITY_CASES_RELATIVE_PATH), 'utf8');
  const secondCases = fs.readFileSync(path.join(secondRoot, CONTINUITY_CASES_RELATIVE_PATH), 'utf8');
  assert.equal(firstCases, secondCases);
  assert.equal(firstCases.includes(renderCollectionStubContinuityCase(SAMPLE_PENDING_COLLECTION)), true);
  assert.equal(firstCases.includes("    checks: ['C3', 'C4'],"), true);
  assert.equal(firstCases.includes('    stub: true,'), true);

  const updatedRatchets = JSON.parse(
    fs.readFileSync(path.join(firstRoot, STATE_RATCHETS_RELATIVE_PATH), 'utf8'),
  ) as StateRatchetData;
  assert.equal(updatedRatchets.legacyCollections.pending.includes(SAMPLE_PENDING_COLLECTION), false);

  assert.throws(() => generateStateCollection(SAMPLE_PENDING_COLLECTION, firstRoot), /already exists/);
  assert.throws(() => generateStateCollection('sessions', firstRoot), /Continuity case "sessions" already exists/);
  assert.throws(() => generateStateCollection('not-a-collection', firstRoot), /Unknown collection/);
  assert.throws(() => generateStateCollection('whiteboards', firstRoot), /legacyCollections\.excluded/);
  assert.throws(() => generateStateCollection(undefined, firstRoot), /Missing collection name/);
});

test('generator emits no unused named exports and leaves no orphan module on invalid ratchets', (testContext) => {
  assert.equal(/\bexport\s+(?:type|interface)\b/.test(renderActionTemplate('rename-session')), false);
  assert.equal(/\bexport\s+(?:type|interface)\b/.test(renderCollectionTemplate('sessions')), false);

  const malformedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-state-gen-bad-'));
  testContext.after(() => {
    fs.rmSync(malformedRoot, { recursive: true, force: true });
  });
  const ratchetsPath = path.join(malformedRoot, STATE_RATCHETS_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(ratchetsPath), { recursive: true });
  fs.writeFileSync(ratchetsPath, '{}\n', 'utf8');

  assert.throws(() => generateStateAction(SAMPLE_PENDING_TYPE, malformedRoot), /missing legacyMutatingActions/);
  assert.equal(fs.existsSync(path.join(malformedRoot, `public/state/actions/${SAMPLE_PENDING_TYPE}.ts`)), false);
  assert.throws(() => generateStateCollection(SAMPLE_PENDING_COLLECTION, malformedRoot), /missing legacyMutatingActions/);
  assert.equal(fs.existsSync(path.join(malformedRoot, `public/state/collections/${SAMPLE_PENDING_COLLECTION}.ts`)), false);
});

test('insertContinuityCaseStub preserves CRLF, handles reordered properties, and detects named constant duplicates', () => {
  const crlfFixture = [
    'const SAVE_HOOK_CASE = {',
    "  checks: ['C1', 'C2', 'C5'],",
    "  name: 'save-hook',",
    '};',
    'export const ACTION_CONTINUITY_STUBS: readonly ActionContinuityCase[] = [',
    '  {',
    "    checks: ['C1', 'C2', 'C5'],",
    "    name: 'add-repo-roots',",
    '  },',
    '  SAVE_HOOK_CASE,',
    '  {',
    "    checks: ['C1', 'C2', 'C5'],",
    "    name: 'update-settings',",
    '  },',
    '];',
    '',
  ].join('\r\n');

  const inserted = insertContinuityCaseStub(
    crlfFixture,
    'action',
    SAMPLE_PENDING_TYPE,
    renderActionStubContinuityCase(SAMPLE_PENDING_TYPE),
  );

  assert.equal(inserted.includes('\r\n'), true);
  assert.equal(/(?<!\r)\n/.test(inserted), false);
  assert.ok(inserted.indexOf("name: 'add-repo-roots'") < inserted.indexOf(`name: '${SAMPLE_PENDING_TYPE}'`));
  assert.ok(inserted.indexOf(`name: '${SAMPLE_PENDING_TYPE}'`) < inserted.indexOf('  SAVE_HOOK_CASE,'));
  assert.throws(
    () => insertContinuityCaseStub(crlfFixture, 'action', 'save-hook', renderActionStubContinuityCase('save-hook')),
    /Continuity case "save-hook" already exists/,
  );
});

test('state:new-action and state:new-collection insert stubs inside empty single-line stub arrays as valid TypeScript', (testContext) => {
  const scratchRoot = createTempRepoRoot();
  testContext.after(() => {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });
  const stubsPath = path.join(scratchRoot, CONTINUITY_CASES_RELATIVE_PATH);
  const emptySingleLineStubs = [
    "import type { ActionContinuityCase, CollectionContinuityCase } from './continuity-cases.ts';",
    '',
    'export const ACTION_CONTINUITY_STUBS: readonly ActionContinuityCase[] = [];',
    '',
    'export const COLLECTION_CONTINUITY_STUBS: readonly CollectionContinuityCase[] = [];',
    '',
  ].join('\n');
  fs.writeFileSync(stubsPath, emptySingleLineStubs, 'utf8');

  generateStateAction(SAMPLE_PENDING_TYPE, scratchRoot);
  generateStateCollection(SAMPLE_PENDING_COLLECTION, scratchRoot);

  const generated = fs.readFileSync(stubsPath, 'utf8');
  assert.equal(
    generated,
    [
      "import type { ActionContinuityCase, CollectionContinuityCase } from './continuity-cases.ts';",
      '',
      'export const ACTION_CONTINUITY_STUBS: readonly ActionContinuityCase[] = [',
      renderActionStubContinuityCase(SAMPLE_PENDING_TYPE),
      '];',
      '',
      'export const COLLECTION_CONTINUITY_STUBS: readonly CollectionContinuityCase[] = [',
      renderCollectionStubContinuityCase(SAMPLE_PENDING_COLLECTION),
      '];',
      '',
    ].join('\n'),
  );
  const stripped = stripTypeScriptTypes(generated, { mode: 'strip' }).replace(/^\s*export\s+/gm, '');
  assert.doesNotThrow(() => new vm.Script(stripped));
});
