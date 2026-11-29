import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { PRODUCT_SOURCE_PATH, coveringRootsOf, pathsReachedFrom, pureUnitTestsIn, repoImportGraphOf } from '../../scripts/core/test-selection-core.ts';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';
import type { FrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const ALLOWED_FILE = 'tests/gates/unit-tests-allowed.json';
const ALLOWED_REASONS = ['security', 'contract'];
const RECORDED_ALLOWED_COUNT = 11;
const RECORDED_PENDING_COUNT = 12;
const SOURCE_PATH = /^(?!site\/).*\.(?:ts|tsx|mjs|js|jsx)$/;
const DATA_PATH = /^(?!site\/).*\.json$/;
const NON_GATE_TEST_FILE = /^tests\/(?!gates\/).*\.test\.ts$/;
const GATE_TEST_FILE = /^tests\/gates\/.*\.test\.ts$/;
const EXEMPTIONS_FILE = 'tests/gates/uncovered-allowed.json';
const RECORDED_EXEMPTION_COUNT = 50;

const UnitTestsAllowed = z.strictObject({
  allowed: z.record(z.string(), z.string()),
  pending: z.array(z.string()),
});

const ReasonByExemptPath = z.record(z.string(), z.string());

interface CoveringTree {
  sourceTextByPath: ReadonlyMap<string, string>;
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>;
  pendingPureTests: readonly string[];
  frozenPrefixesByFeature: FrozenPathPrefixesByFeature;
}

interface ExemptionLists {
  uncoveredPaths: readonly string[];
  reasonByExemptPath: Readonly<Record<string, string>>;
  recordedCount: number;
}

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

function uncoveredProductSourcePathsIn({ sourceTextByPath, dependentsByPath, pendingPureTests, frozenPrefixesByFeature }: CoveringTree): string[] {
  const sourcePaths = [...sourceTextByPath.keys()];
  const coveringRoots = coveringRootsOf({
    sourceTextByPath,
    testFiles: sourcePaths.filter((sourcePath) => NON_GATE_TEST_FILE.test(sourcePath)),
    gateTestFiles: sourcePaths.filter((sourcePath) => GATE_TEST_FILE.test(sourcePath)),
    pendingPureTests,
  });
  const reachedPaths = pathsReachedFrom(dependentsByPath, coveringRoots);
  return sourcePaths
    .filter((sourcePath) => PRODUCT_SOURCE_PATH.test(sourcePath) && !reachedPaths.has(sourcePath) && frozenFeatureOfPath(sourcePath, frozenPrefixesByFeature) === null)
    .sort();
}

function exemptionViolationsIn({ uncoveredPaths, reasonByExemptPath, recordedCount }: ExemptionLists): string[] {
  const uncoveredPathSet = new Set(uncoveredPaths);
  const exemptPaths = Object.keys(reasonByExemptPath);
  const violations: string[] = [];
  for (const uncoveredPath of uncoveredPaths) {
    if (Object.hasOwn(reasonByExemptPath, uncoveredPath)) continue;
    violations.push(`${uncoveredPath} has no covering check: add one, never an entry in ${EXEMPTIONS_FILE}`);
  }
  for (const [exemptPath, reason] of Object.entries(reasonByExemptPath)) {
    if (!uncoveredPathSet.has(exemptPath)) violations.push(`${EXEMPTIONS_FILE}: ${exemptPath} is now covered, frozen or gone; remove its entry and lower RECORDED_EXEMPTION_COUNT`);
    if (reason.trim() === '') violations.push(`${EXEMPTIONS_FILE}: ${exemptPath} has no reason; say why nothing can cover it`);
  }
  if (exemptPaths.length > recordedCount) {
    violations.push(`${EXEMPTIONS_FILE} lists ${exemptPaths.length} uncovered files, ${recordedCount} recorded: the list only shrinks, and a new uncovered file never joins it`);
  }
  if (exemptPaths.length < recordedCount) violations.push(`${EXEMPTIONS_FILE} now lists ${exemptPaths.length} uncovered files: lower RECORDED_EXEMPTION_COUNT from ${recordedCount}`);
  return violations;
}

const trackedSourcePaths = trackedFiles(SOURCE_PATH);
const trackedSourceTextByPath = new Map(trackedSourcePaths.map((sourcePath) => [sourcePath, readTracked(sourcePath)]));
const trackedDataPaths = trackedFiles(DATA_PATH);
const packageJsonText = readTracked('package.json');
const unitTestLists = UnitTestsAllowed.parse(JSON.parse(readTracked(ALLOWED_FILE)));

test('every pure unit test file is allowed for security or contract, or still pending removal', () => {
  assert.ok(trackedSourcePaths.length > 1000, `expected to scan the source tree, only found ${trackedSourcePaths.length} files`);
  const { specifiersByPath, dependentsByPath } = repoImportGraphOf({
    sourceTextByPath: trackedSourceTextByPath,
    importlessPaths: trackedDataPaths,
    packageJsonText,
    importsCounted: 'runtime',
  });
  const pureTestFiles = pureUnitTestsIn({ testFiles: trackedSourcePaths.filter((sourcePath) => NON_GATE_TEST_FILE.test(sourcePath)), specifiersByPath, dependentsByPath });
  const lists = unitTestLists;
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

test('every product source file is covered, frozen or exempt with a reason, and the exemptions only shrink', () => {
  const { dependentsByPath } = repoImportGraphOf({ sourceTextByPath: trackedSourceTextByPath, importlessPaths: trackedDataPaths, packageJsonText });
  const uncoveredPaths = uncoveredProductSourcePathsIn({
    sourceTextByPath: trackedSourceTextByPath,
    dependentsByPath,
    pendingPureTests: unitTestLists.pending,
    frozenPrefixesByFeature: readFrozenPathPrefixesByFeature(),
  });
  const reasonByExemptPath = ReasonByExemptPath.parse(JSON.parse(readTracked(EXEMPTIONS_FILE)));
  assert.deepEqual(exemptionViolationsIn({ uncoveredPaths, reasonByExemptPath, recordedCount: RECORDED_EXEMPTION_COUNT }), []);
});

test('the uncovered exemption check fails on planted new, stale, unexplained and uncounted exemptions', () => {
  const sourceTextByPath = new Map([
    ['server/entry.ts', "import { covered } from './covered.ts';\nconsole.log(covered);\n"],
    ['server/covered.ts', 'export const covered = 1;\n'],
    ['server/only-pending.ts', 'export const onlyPending = 1;\n'],
    ['public/ui/Named.tsx', 'export const Named = 1;\n'],
    ['public/ui/types.d.ts', 'export type Unread = number;\n'],
    ['server/wargames/orders.ts', 'export const orders = 1;\n'],
    ['harness/browser/named-case.ts', "const NAMED_MODULE_URL = '/ui/Named.tsx';\n"],
    ['tests/covered.test.ts', "import { covered } from '../server/covered.ts';\n"],
    ['tests/only-pending.test.ts', "import { onlyPending } from '../server/only-pending.ts';\n"],
  ]);
  const { dependentsByPath } = repoImportGraphOf({ sourceTextByPath, importlessPaths: [], packageJsonText: '{}' });
  const uncoveredPaths = uncoveredProductSourcePathsIn({
    sourceTextByPath,
    dependentsByPath,
    pendingPureTests: ['tests/only-pending.test.ts'],
    frozenPrefixesByFeature: { wargames: ['server/wargames/'] },
  });
  assert.deepEqual(uncoveredPaths, ['server/entry.ts', 'server/only-pending.ts']);

  const reasonForEach = { 'server/entry.ts': 'entry point: started as a process, never imported', 'server/only-pending.ts': 'reached only by a pending pure unit test' };
  const violationsWith = (lists: Partial<ExemptionLists>) => exemptionViolationsIn({ uncoveredPaths, reasonByExemptPath: reasonForEach, recordedCount: 2, ...lists });
  assert.deepEqual(violationsWith({}), []);

  assert.deepEqual(violationsWith({ reasonByExemptPath: { 'server/entry.ts': 'entry point' }, recordedCount: 1 }), [
    `server/only-pending.ts has no covering check: add one, never an entry in ${EXEMPTIONS_FILE}`,
  ]);
  for (const stalePath of ['server/covered.ts', 'server/wargames/orders.ts', 'server/deleted.ts']) {
    const staleEntry = violationsWith({ reasonByExemptPath: { ...reasonForEach, [stalePath]: 'stale' }, recordedCount: 3 });
    assert.deepEqual(staleEntry.map((violation) => violation.includes(`${stalePath} is now covered, frozen or gone; remove its entry`)), [true]);
  }
  assert.equal(violationsWith({ reasonByExemptPath: { ...reasonForEach, 'server/entry.ts': ' ' } }).length, 1);
  assert.deepEqual(violationsWith({ recordedCount: 1 }).map((violation) => violation.includes('the list only shrinks')), [true]);
  assert.deepEqual(violationsWith({ recordedCount: 3 }).map((violation) => violation.includes('lower RECORDED_EXEMPTION_COUNT from 3')), [true]);
});
