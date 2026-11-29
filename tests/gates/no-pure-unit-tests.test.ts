import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { pureUnitTestsIn, repoImportGraphOf } from '../../scripts/core/test-selection-core.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const ALLOWED_FILE = 'tests/gates/unit-tests-allowed.json';
const ALLOWED_REASONS = ['security', 'contract'];
const RECORDED_ALLOWED_COUNT = 11;
const RECORDED_PENDING_COUNT = 17;
const SOURCE_PATH = /^(?!site\/).*\.(?:ts|tsx|mjs|js|jsx)$/;
const DATA_PATH = /^(?!site\/).*\.json$/;
const NON_GATE_TEST_FILE = /^tests\/(?!gates\/).*\.test\.ts$/;

const UnitTestsAllowed = z.strictObject({
  allowed: z.record(z.string(), z.string()),
  pending: z.array(z.string()),
});

interface PureUnitTestLists {
  pureTestFiles: readonly string[];
  allowedReasonByPath: Readonly<Record<string, string>>;
  pendingPaths: readonly string[];
  recordedAllowedCount: number;
  recordedPendingCount: number;
}

function listSizeViolationsIn(listName: string, listedCount: number, recordedCount: number): string[] {
  if (listedCount > recordedCount) {
    return [`${ALLOWED_FILE} lists ${listedCount} ${listName} pure unit tests, ${recordedCount} recorded: the ${listName} list only shrinks, and a new pure unit test never joins it`];
  }
  if (listedCount < recordedCount) {
    return [`${ALLOWED_FILE} now lists ${listedCount} ${listName} pure unit tests: lower RECORDED_${listName.toUpperCase()}_COUNT from ${recordedCount}`];
  }
  return [];
}

function pureUnitTestViolationsIn({ pureTestFiles, allowedReasonByPath, pendingPaths, recordedAllowedCount, recordedPendingCount }: PureUnitTestLists): string[] {
  const pureTestFileSet = new Set(pureTestFiles);
  const pendingPathSet = new Set(pendingPaths);
  const allowedPaths = Object.keys(allowedReasonByPath);
  const violations: string[] = [];
  for (const pureTestFile of pureTestFiles) {
    if (pureTestFile in allowedReasonByPath || pendingPathSet.has(pureTestFile)) continue;
    violations.push(
      `${pureTestFile} is a pure unit test: nothing it imports can read a file, spawn a process or open a socket. Prove the behavior with a gate in tests/gates/, a contract test, a fixture replay, a browser harness scenario or an e2e case, and never add it to ${ALLOWED_FILE}.`,
    );
  }
  for (const [allowedPath, reason] of Object.entries(allowedReasonByPath)) {
    if (!ALLOWED_REASONS.includes(reason)) violations.push(`${ALLOWED_FILE}: ${allowedPath} has the reason "${reason}"; the only reasons are security and contract`);
    if (pendingPathSet.has(allowedPath)) violations.push(`${ALLOWED_FILE}: ${allowedPath} is both allowed and pending; keep one`);
  }
  for (const listedPath of [...allowedPaths, ...pendingPaths]) {
    if (pureTestFileSet.has(listedPath)) continue;
    violations.push(`${ALLOWED_FILE}: ${listedPath} is not a pure unit test file in the tree; remove its entry`);
  }
  return [
    ...violations,
    ...listSizeViolationsIn('allowed', allowedPaths.length, recordedAllowedCount),
    ...listSizeViolationsIn('pending', pendingPaths.length, recordedPendingCount),
  ];
}

test('every pure unit test file is allowed for security or contract, or still pending removal', () => {
  const sourcePaths = trackedFiles(SOURCE_PATH);
  assert.ok(sourcePaths.length > 1000, `expected to scan the source tree, only found ${sourcePaths.length} files`);
  const { specifiersByPath, dependentsByPath } = repoImportGraphOf({
    sourceTextByPath: new Map(sourcePaths.map((sourcePath) => [sourcePath, readTracked(sourcePath)])),
    importlessPaths: trackedFiles(DATA_PATH),
    packageJsonText: readTracked('package.json'),
    importsCounted: 'runtime',
  });
  const pureTestFiles = pureUnitTestsIn({ testFiles: sourcePaths.filter((sourcePath) => NON_GATE_TEST_FILE.test(sourcePath)), specifiersByPath, dependentsByPath });
  const lists = UnitTestsAllowed.parse(JSON.parse(readTracked(ALLOWED_FILE)));
  assert.deepEqual(
    pureUnitTestViolationsIn({
      pureTestFiles,
      allowedReasonByPath: lists.allowed,
      pendingPaths: lists.pending,
      recordedAllowedCount: RECORDED_ALLOWED_COUNT,
      recordedPendingCount: RECORDED_PENDING_COUNT,
    }),
    [],
  );
});

test('no-pure-unit-tests gate fails on a planted new pure test, a bad reason, a grown or swapped list, a stale entry and a path on both lists', () => {
  const { specifiersByPath, dependentsByPath } = repoImportGraphOf({
    sourceTextByPath: new Map([
      ['shared/sum-core.ts', "import { z } from 'zod';\nexport const Sum = z.number();\n"],
      ['server/store.ts', "import fs from 'node:fs';\nexport const readStore = () => fs.readFileSync('store', 'utf8');\n"],
      ['server/store-view.ts', "import { readStore } from './store.ts';\nexport const storeView = () => readStore();\n"],
      ['tests/sum-core.test.ts', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { Sum } from '../shared/sum-core.ts';\n"],
      ['tests/sum-contract.test.ts', "import test from 'node:test';\nimport type { Stats } from 'node:fs';\nimport type { storeView } from '../server/store-view.ts';\nimport { Sum } from '../shared/sum-core.ts';\n"],
      ['tests/store-view.test.ts', "import test from 'node:test';\nimport { storeView } from '../server/store-view.ts';\n"],
      ['tests/spawned.test.ts', "import { spawnSync } from 'node:child_process';\n"],
      ['tests/served.test.ts', "import express from 'express';\n"],
    ]),
    importlessPaths: [],
    packageJsonText: '{}',
    importsCounted: 'runtime',
  });
  const testFiles = ['tests/sum-core.test.ts', 'tests/sum-contract.test.ts', 'tests/store-view.test.ts', 'tests/spawned.test.ts', 'tests/served.test.ts'];
  const pureTestFiles = pureUnitTestsIn({ testFiles, specifiersByPath, dependentsByPath });
  assert.deepEqual(pureTestFiles, ['tests/sum-contract.test.ts', 'tests/sum-core.test.ts']);

  const violationsWith = (lists: Partial<PureUnitTestLists>) =>
    pureUnitTestViolationsIn({
      pureTestFiles,
      allowedReasonByPath: { 'tests/sum-contract.test.ts': 'contract' },
      pendingPaths: ['tests/sum-core.test.ts'],
      recordedAllowedCount: 1,
      recordedPendingCount: 1,
      ...lists,
    });
  assert.deepEqual(violationsWith({}), []);

  const newPureTest = violationsWith({ pendingPaths: [], recordedPendingCount: 0 });
  assert.equal(newPureTest.length, 1);
  assert.match(newPureTest[0] ?? '', /^tests\/sum-core\.test\.ts is a pure unit test: .*a gate in tests\/gates\/, a contract test, a fixture replay, a browser harness scenario or an e2e case/);

  assert.equal(violationsWith({ allowedReasonByPath: { 'tests/sum-contract.test.ts': 'coverage' } }).length, 1);
  const grownAllowedList = violationsWith({ allowedReasonByPath: { 'tests/sum-contract.test.ts': 'contract', 'tests/sum-core.test.ts': 'security' }, pendingPaths: [], recordedPendingCount: 0 });
  assert.deepEqual(grownAllowedList.map((violation) => violation.includes('the allowed list only shrinks')), [true]);
  const swappedIntoPending = violationsWith({ allowedReasonByPath: { 'tests/sum-core.test.ts': 'contract' }, pendingPaths: ['tests/sum-contract.test.ts', 'tests/typed-new.test.ts'] });
  assert.ok(swappedIntoPending.some((violation) => violation.includes('the pending list only shrinks')));
  assert.equal(violationsWith({ recordedAllowedCount: 2 }).length, 1);
  assert.equal(violationsWith({ recordedPendingCount: 2 }).length, 1);
  assert.equal(violationsWith({ pendingPaths: ['tests/sum-core.test.ts', 'tests/store-view.test.ts'], recordedPendingCount: 2 }).length, 1);
  assert.equal(violationsWith({ pendingPaths: ['tests/sum-core.test.ts', 'tests/deleted.test.ts'], recordedPendingCount: 2 }).length, 1);
  assert.equal(violationsWith({ pendingPaths: ['tests/sum-core.test.ts', 'tests/sum-contract.test.ts'], recordedPendingCount: 2 }).length, 1);
});
