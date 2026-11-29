import '../harness/support/git-local-env.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { clock } from '../shared/clock.ts';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../tests/helpers/frozen-paths.ts';
import {
  PRODUCT_SOURCE_PATH,
  coveringRootsOf,
  extractFixtureKeys,
  globalInfrastructureTriggerOf,
  repoImportGraphOf,
  selectContinuityCases,
  selectCoveringTests,
} from './core/test-selection-core.ts';
import type { ContinuitySelection, TestSelectionResult } from './core/test-selection-core.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SOURCE_GLOBS = ['*.ts', '*.tsx', '*.mjs', '*.js', '*.jsx', '*.json'];
const CONTINUITY_ONLY_ENV = 'GLIMMERVOID_CONTINUITY_ONLY';
const UNIT_TESTS_ALLOWED_FILE = 'tests/gates/unit-tests-allowed.json';
const UNCOVERED_ALLOWED_FILE = 'tests/gates/uncovered-allowed.json';
const PendingPureTests = z.object({ pending: z.array(z.string()) });
const ReasonByExemptPath = z.record(z.string(), z.string());
const USAGE = 'usage: node scripts/test-covering.ts [--since <ref> | --changed <path>... | --all] [--list] [--no-gates]';

type DiffChoice = { kind: 'all' } | { kind: 'since'; commit: string | null } | { kind: 'changed'; paths: string[] };

interface RunRequest {
  choice: DiffChoice;
  isListOnly: boolean;
  includeGates: boolean;
}

function gitLines(gitArguments: readonly string[]): string[] | null {
  const run = spawnSync('git', gitArguments, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) return null;
  return run.stdout.split('\n').filter((line) => line !== '');
}

function listRepoSourcePaths(): string[] | null {
  const listed = gitLines(['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_GLOBS]);
  if (listed === null) return null;
  return listed.filter((sourcePath) => !sourcePath.startsWith('site/') && fs.existsSync(path.join(REPO_ROOT, sourcePath)));
}

function normalizeChangedPath(rawPath: string): string {
  const posixRaw = rawPath.replaceAll('\\', '/');
  const resolved = path.resolve(REPO_ROOT, posixRaw);
  return path.relative(REPO_ROOT, resolved).replaceAll('\\', '/');
}

function partitionTestFiles(sourcePaths: readonly string[]): { testFiles: string[]; gateTestFiles: string[] } {
  const testFiles: string[] = [];
  const gateTestFiles: string[] = [];
  for (const sourcePath of sourcePaths) {
    if (!sourcePath.startsWith('tests/') || !sourcePath.endsWith('.test.ts')) continue;
    if (sourcePath.startsWith('tests/gates/')) {
      gateTestFiles.push(sourcePath);
      continue;
    }
    testFiles.push(sourcePath);
  }
  return { testFiles: testFiles.sort(), gateTestFiles: gateTestFiles.sort() };
}

function defaultBaseRef(): string | null {
  for (const candidate of ['main', 'origin/main']) {
    const resolved = gitLines(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
    if (resolved !== null && resolved.length > 0) return candidate;
  }
  return null;
}

function changedPathsSince(requestedCommit: string | null): string[] | null {
  const targetRef = requestedCommit ?? defaultBaseRef();
  if (targetRef === null) return null;
  const mergeBase = gitLines(['merge-base', targetRef, 'HEAD'])?.[0];
  if (mergeBase === undefined) return null;
  const changedTrackedPaths = gitLines(['diff', '--name-only', mergeBase]);
  const untrackedPaths = gitLines(['ls-files', '--others', '--exclude-standard']);
  if (changedTrackedPaths === null || untrackedPaths === null) return null;
  return [...new Set([...changedTrackedPaths, ...untrackedPaths])];
}

function readRepoJson(repoPath: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, repoPath), 'utf8'));
}

function scanRepoGraphAndFixtures(sourcePaths: readonly string[], changedPaths: readonly string[]): {
  dependentsByPath: Map<string, Set<string>>;
  filesByFixtureKey: Map<string, string[]>;
  sourceTextByPath: Map<string, string>;
} {
  const sourceTextByPath = new Map<string, string>();
  const filesByFixtureKey = new Map<string, string[]>();
  for (const sourcePath of sourcePaths) {
    if (sourcePath.endsWith('.json')) continue;
    const sourceText = fs.readFileSync(path.join(REPO_ROOT, sourcePath), 'utf8');
    sourceTextByPath.set(sourcePath, sourceText);
    if (!sourcePath.startsWith('tests/') || sourcePath.startsWith('tests/gates/') || sourcePath.startsWith('tests/fixtures/')) continue;
    for (const fixtureKey of extractFixtureKeys(sourceText)) {
      const linkedFiles = filesByFixtureKey.get(fixtureKey) ?? [];
      linkedFiles.push(sourcePath);
      filesByFixtureKey.set(fixtureKey, linkedFiles);
    }
  }
  const { dependentsByPath } = repoImportGraphOf({
    sourceTextByPath,
    importlessPaths: [...sourcePaths.filter((sourcePath) => sourcePath.endsWith('.json')), ...changedPaths],
    packageJsonText: fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  });
  return { dependentsByPath, filesByFixtureKey, sourceTextByPath };
}

function fullSuiteResult(testFiles: readonly string[], gateTestFiles: readonly string[], reason: string): TestSelectionResult {
  const allTests = [...new Set([...gateTestFiles, ...testFiles])].sort();
  return {
    selected: allTests.map((testFile) => ({ testFile, reasons: [reason] })),
    escalatedToFullSuite: true,
    escalationReason: reason,
    uncoveredPaths: [],
    changedPublicFolders: [],
  };
}

interface RequestSelection {
  result: TestSelectionResult;
  hadChangedPaths: boolean;
  changedPaths: readonly string[];
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>;
}

const NO_DEPENDENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

function selectForRequest(choice: DiffChoice, sourcePaths: readonly string[], includeGates: boolean): RequestSelection {
  const { testFiles, gateTestFiles } = partitionTestFiles(sourcePaths);
  const activeGateTestFiles = includeGates ? gateTestFiles : [];
  if (choice.kind === 'all') {
    return { result: fullSuiteResult(testFiles, activeGateTestFiles, '--all'), hadChangedPaths: true, changedPaths: [], dependentsByPath: NO_DEPENDENTS };
  }
  const changedPaths = choice.kind === 'changed' ? choice.paths.map(normalizeChangedPath) : changedPathsSince(choice.commit);
  if (changedPaths === null) {
    const refLabel = choice.kind === 'since' ? (choice.commit ?? 'main') : 'the change';
    return {
      result: fullSuiteResult(testFiles, activeGateTestFiles, `git could not diff against ${refLabel}, so the full suite runs`),
      hadChangedPaths: true,
      changedPaths: [],
      dependentsByPath: NO_DEPENDENTS,
    };
  }
  if (changedPaths.length === 0) {
    return {
      result: { selected: [], escalatedToFullSuite: false, escalationReason: null, uncoveredPaths: [], changedPublicFolders: [] },
      hadChangedPaths: false,
      changedPaths: [],
      dependentsByPath: NO_DEPENDENTS,
    };
  }
  if (globalInfrastructureTriggerOf(changedPaths) !== null) {
    return {
      result: selectCoveringTests({ changedPaths, testFiles, gateTestFiles: activeGateTestFiles, dependentsByPath: NO_DEPENDENTS }),
      hadChangedPaths: true,
      changedPaths,
      dependentsByPath: NO_DEPENDENTS,
    };
  }
  const { dependentsByPath, filesByFixtureKey, sourceTextByPath } = scanRepoGraphAndFixtures(sourcePaths, changedPaths);
  const coveringRoots = coveringRootsOf({
    sourceTextByPath,
    testFiles,
    gateTestFiles,
    pendingPureTests: PendingPureTests.parse(readRepoJson(UNIT_TESTS_ALLOWED_FILE)).pending,
  });
  return {
    result: selectCoveringTests({ changedPaths, testFiles, gateTestFiles: activeGateTestFiles, dependentsByPath, filesByFixtureKey, coveringRoots }),
    hadChangedPaths: true,
    changedPaths,
    dependentsByPath,
  };
}

function parseRunRequest(argumentList: readonly string[]): RunRequest | null {
  let isListOnly = false;
  let includeGates = true;
  const positionalFlags: string[] = [];
  for (const argument of argumentList) {
    if (argument === '--list') {
      isListOnly = true;
      continue;
    }
    if (argument === '--no-gates') {
      includeGates = false;
      continue;
    }
    positionalFlags.push(argument);
  }
  if (positionalFlags.length === 0) return { choice: { kind: 'since', commit: null }, isListOnly, includeGates };
  const [flag, ...values] = positionalFlags;
  if (flag === '--all' && values.length === 0) return { choice: { kind: 'all' }, isListOnly, includeGates };
  if (flag === '--since' && values.length === 1) return { choice: { kind: 'since', commit: values[0] }, isListOnly, includeGates };
  if (flag === '--changed' && values.length > 0) return { choice: { kind: 'changed', paths: values }, isListOnly, includeGates };
  return null;
}

function failingUncoveredPathsIn(uncoveredPaths: readonly string[]): string[] {
  if (uncoveredPaths.length === 0) return [];
  const frozenPrefixesByFeature = readFrozenPathPrefixesByFeature();
  const reasonByExemptPath = ReasonByExemptPath.parse(readRepoJson(UNCOVERED_ALLOWED_FILE));
  return uncoveredPaths.filter(
    (uncoveredPath) =>
      PRODUCT_SOURCE_PATH.test(uncoveredPath)
      && fs.existsSync(path.join(REPO_ROOT, uncoveredPath))
      && frozenFeatureOfPath(uncoveredPath, frozenPrefixesByFeature) === null
      && !Object.hasOwn(reasonByExemptPath, uncoveredPath),
  );
}

function runTestFiles(testFiles: readonly string[]): number {
  const startedAt = clock.nowMs();
  const run = spawnSync(
    process.execPath,
    ['--import', './tests/helpers/isolate-home.ts', '--test', ...testFiles],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );
  console.log(`[test:covering] ran ${testFiles.length} test file(s) in ${clock.nowMs() - startedAt} ms`);
  return run.status ?? 1;
}

function runContinuityScenario(selection: Exclude<ContinuitySelection, { kind: 'none' }>): number {
  if (process.platform === 'win32') {
    console.log('[test:covering] continuity scenario skipped: the browser harness runs on Linux and macOS only');
    return 0;
  }
  const startedAt = clock.nowMs();
  const harnessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== CONTINUITY_ONLY_ENV));
  if (selection.kind === 'cases') harnessEnv[CONTINUITY_ONLY_ENV] = selection.caseNames.join(',');
  const run = spawnSync(process.execPath, ['harness/browser/harness.ts', '--only', 'continuity'], { cwd: REPO_ROOT, stdio: 'inherit', env: harnessEnv });
  console.log(`[test:covering] ran the continuity scenario in ${clock.nowMs() - startedAt} ms`);
  const harnessStatus = run.status ?? 1;
  if (harnessStatus !== 0) console.log('[test:covering] continuity scenario failed; when the harness could not launch Chromium, run scripts/install-browsers.sh');
  return harnessStatus;
}

function main(argumentList: readonly string[]): number {
  const request = parseRunRequest(argumentList);
  if (request === null) {
    console.error(USAGE);
    return 2;
  }

  const selectStartedAt = clock.nowMs();
  const sourcePaths = listRepoSourcePaths();
  if (sourcePaths === null) {
    console.error('[test:covering] git ls-files failed; cannot determine covering tests');
    return 1;
  }
  const { gateTestFiles } = partitionTestFiles(sourcePaths);
  const { result, hadChangedPaths, changedPaths, dependentsByPath } = selectForRequest(request.choice, sourcePaths, request.includeGates);
  const continuity = selectContinuityCases(changedPaths, dependentsByPath);
  const selectMs = clock.nowMs() - selectStartedAt;

  if (!hadChangedPaths) {
    console.log(`[test:covering] no changed files (${selectMs} ms)`);
    return 0;
  }

  const selectedNonGateOrAll = result.selected.map((entry) => entry.testFile);
  const filesToRun = result.escalatedToFullSuite
    ? selectedNonGateOrAll
    : [...new Set([...(request.includeGates ? gateTestFiles : []), ...selectedNonGateOrAll])].sort();

  if (result.escalatedToFullSuite && result.escalationReason !== null) {
    console.log(`[test:covering] full suite: ${result.escalationReason}`);
  }
  if (!result.escalatedToFullSuite) {
    for (const entry of result.selected) {
      console.log(`[test:covering] ${entry.testFile}: ${entry.reasons.join('; ')}`);
    }
    if (request.includeGates && gateTestFiles.length > 0) {
      console.log(`[test:covering] + ${gateTestFiles.length} gate test file(s)`);
    }
  }
  const failingUncoveredPaths = failingUncoveredPathsIn(result.uncoveredPaths);
  const failingUncoveredPathSet = new Set(failingUncoveredPaths);
  for (const uncoveredPath of result.uncoveredPaths) {
    if (failingUncoveredPathSet.has(uncoveredPath)) continue;
    console.log(`[test:covering] no test covers ${uncoveredPath}`);
  }
  for (const failingPath of failingUncoveredPaths) {
    console.error(`[test:covering] nothing covers ${failingPath}: add a gate, a contract test, a fixture replay, a browser harness scenario or an e2e case that reaches it`);
  }
  if (result.changedPublicFolders.length > 0) {
    console.log(`[test:covering] public/ folders changed (their own browser cases are not selected): ${result.changedPublicFolders.join(', ')}`);
  }
  if (continuity.kind === 'cases') console.log(`[test:covering] continuity cases: ${continuity.caseNames.join(', ')}`);
  if (continuity.kind === 'whole') console.log(`[test:covering] continuity: whole scenario (${continuity.causedBy} changed)`);
  console.log(`[test:covering] selected ${filesToRun.length} test file(s) in ${selectMs} ms`);

  if (request.isListOnly) return 0;
  const testStatus = filesToRun.length === 0 ? 0 : runTestFiles(filesToRun);
  const continuityStatus = testStatus !== 0 || continuity.kind === 'none' ? 0 : runContinuityScenario(continuity);
  if (testStatus !== 0) return testStatus;
  if (continuityStatus !== 0) return continuityStatus;
  if (failingUncoveredPaths.length === 0) return 0;
  console.error(`[test:covering] ${failingUncoveredPaths.length} changed source file(s) have nothing covering them`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
