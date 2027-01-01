import '../harness/support/git-local-env.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { SCENARIOS, scenariosCovering } from '../harness/browser/cases-core.ts';
import { EXIT_HARNESS_ERROR } from '../harness/browser/report-core.ts';
import { clock } from '../shared/clock.ts';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../tests/helpers/frozen-paths.ts';
import {
  PRODUCT_SOURCE_PATH,
  coveringRootsOf,
  extractFixtureKeys,
  globalInfrastructureTriggerOf,
  pathsReachedFrom,
  repoImportGraphOf,
  selectCoveringTests,
  withoutVersionBumps,
} from './core/test-selection-core.ts';
import type { TestSelectionResult } from './core/test-selection-core.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SOURCE_GLOBS = ['*.ts', '*.tsx', '*.mjs', '*.js', '*.jsx', '*.json'];
const UNIT_TESTS_ALLOWED_FILE = 'tests/gates/unit-tests-allowed.json';
const UNCOVERED_ALLOWED_FILE = 'tests/gates/uncovered-allowed.json';
const TEST_FILE_TIMEOUT_MS = 300_000;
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
  const changedTrackedPaths = gitLines(['diff', '--name-only', '--no-renames', mergeBase]);
  const untrackedPaths = gitLines(['ls-files', '--others', '--exclude-standard']);
  if (changedTrackedPaths === null || untrackedPaths === null) return null;
  return withoutVersionBumps(
    [...new Set([...changedTrackedPaths, ...untrackedPaths])],
    (repoPath) => gitLines(['show', `${mergeBase}:${repoPath}`])?.join('\n') ?? null,
    (repoPath) => fs.existsSync(path.join(REPO_ROOT, repoPath)) ? fs.readFileSync(path.join(REPO_ROOT, repoPath), 'utf8') : null,
  );
}

function readRepoJson(repoPath: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, repoPath), 'utf8'));
}

function scanRepoGraphAndFixtures(sourcePaths: readonly string[], changedPaths: readonly string[]): {
  runtimeDependentsByPath: Map<string, Set<string>>;
  allDependentsByPath: Map<string, Set<string>>;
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
  const graphSources = {
    sourceTextByPath,
    importlessPaths: [...sourcePaths.filter((sourcePath) => sourcePath.endsWith('.json')), ...changedPaths],
    packageJsonText: fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  };
  return {
    runtimeDependentsByPath: repoImportGraphOf({ ...graphSources, importsCounted: 'runtime' }).dependentsByPath,
    allDependentsByPath: repoImportGraphOf(graphSources).dependentsByPath,
    filesByFixtureKey,
    sourceTextByPath,
  };
}

function fullSuiteResult(testFiles: readonly string[], gateTestFiles: readonly string[], reason: string): TestSelectionResult {
  const allTests = [...new Set([...gateTestFiles, ...testFiles])].sort();
  return {
    selected: allTests.map((testFile) => ({ testFile, reasons: [reason] })),
    escalatedToFullSuite: true,
    escalationReason: reason,
    uncoveredPaths: [],
    changedPublicFolders: [...new Set(SCENARIOS.flatMap((scenario) => scenario.covers))].sort(),
  };
}

interface RequestSelection {
  result: TestSelectionResult;
  hadChangedPaths: boolean;
}

const NO_DEPENDENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

function selectForRequest(choice: DiffChoice, sourcePaths: readonly string[], includeGates: boolean): RequestSelection {
  const { testFiles, gateTestFiles } = partitionTestFiles(sourcePaths);
  const activeGateTestFiles = includeGates ? gateTestFiles : [];
  if (choice.kind === 'all') {
    return { result: fullSuiteResult(testFiles, activeGateTestFiles, '--all'), hadChangedPaths: true };
  }
  const changedPaths = choice.kind === 'changed' ? choice.paths.map(normalizeChangedPath) : changedPathsSince(choice.commit);
  if (changedPaths === null) {
    const refLabel = choice.kind === 'since' ? (choice.commit ?? 'main') : 'the change';
    return {
      result: fullSuiteResult(testFiles, activeGateTestFiles, `git could not diff against ${refLabel}, so the full suite runs`),
      hadChangedPaths: true,
    };
  }
  if (changedPaths.length === 0) {
    return {
      result: { selected: [], escalatedToFullSuite: false, escalationReason: null, uncoveredPaths: [], changedPublicFolders: [] },
      hadChangedPaths: false,
    };
  }
  if (globalInfrastructureTriggerOf(changedPaths) !== null) {
    return {
      result: selectCoveringTests({ changedPaths, testFiles, gateTestFiles: activeGateTestFiles, dependentsByPath: NO_DEPENDENTS }),
      hadChangedPaths: true,
    };
  }
  const { runtimeDependentsByPath, allDependentsByPath, filesByFixtureKey, sourceTextByPath } = scanRepoGraphAndFixtures(sourcePaths, changedPaths);
  const coveringRoots = coveringRootsOf({
    sourceTextByPath,
    testFiles,
    gateTestFiles,
    pendingPureTests: PendingPureTests.parse(readRepoJson(UNIT_TESTS_ALLOWED_FILE)).pending,
  });
  const selection = selectCoveringTests({
    changedPaths,
    testFiles,
    gateTestFiles: activeGateTestFiles,
    dependentsByPath: runtimeDependentsByPath,
    filesByFixtureKey,
    coveringRoots,
  });
  const pathsCoveredByAnyImport = pathsReachedFrom(allDependentsByPath, coveringRoots);
  const uncoveredPaths = selection.uncoveredPaths.filter((uncoveredPath) => !pathsCoveredByAnyImport.has(uncoveredPath));
  return { result: { ...selection, uncoveredPaths }, hadChangedPaths: true };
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
    ['--import', './tests/helpers/isolate-home.ts', '--test', `--test-timeout=${TEST_FILE_TIMEOUT_MS}`, ...testFiles],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );
  console.log(`[test:covering] ran ${testFiles.length} test file(s) in ${clock.nowMs() - startedAt} ms`);
  return run.status ?? 1;
}

function browserCasesFor(changedPublicFolders: readonly string[]): string[] {
  const caseNames = scenariosCovering(changedPublicFolders);
  const foldersWithoutCase = changedPublicFolders.filter((folder) => scenariosCovering([folder]).length === 0);
  if (foldersWithoutCase.length > 0) console.log(`[test:covering] no browser case covers ${foldersWithoutCase.join(', ')}`);
  if (caseNames.length > 0) console.log(`[test:covering] + ${caseNames.length} browser case(s): ${caseNames.join(', ')}`);
  return caseNames;
}

function runBrowserCases(caseNames: readonly string[]): number {
  if (caseNames.length === 0) return 0;
  if (process.platform === 'win32') {
    console.log('[test:covering] browser cases do not run on Windows; run them on Linux or macOS');
    return 0;
  }
  const startedAt = clock.nowMs();
  const run = spawnSync(process.execPath, ['harness/browser/harness.ts', ...caseNames.flatMap((caseName) => ['--only', caseName])], { cwd: REPO_ROOT, stdio: 'inherit' });
  console.log(`[test:covering] ran ${caseNames.length} browser case(s) in ${clock.nowMs() - startedAt} ms`);
  if (run.status === EXIT_HARNESS_ERROR) console.error('[test:covering] the browser cases could not run; if the browser is missing, run scripts/install-browsers.sh');
  return run.status ?? 1;
}

function runTestsAndBrowserCases(testFiles: readonly string[], caseNames: readonly string[]): number {
  const testStatus = testFiles.length === 0 ? 0 : runTestFiles(testFiles);
  const browserStatus = runBrowserCases(caseNames);
  return testStatus === 0 ? browserStatus : testStatus;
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
  const { result, hadChangedPaths } = selectForRequest(request.choice, sourcePaths, request.includeGates);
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
  const browserCases = browserCasesFor(result.changedPublicFolders);
  console.log(`[test:covering] selected ${filesToRun.length} test file(s) in ${selectMs} ms`);

  if (request.isListOnly) return 0;
  const runStatus = runTestsAndBrowserCases(filesToRun, browserCases);
  if (runStatus !== 0) return runStatus;
  if (failingUncoveredPaths.length === 0) return 0;
  console.error(`[test:covering] ${failingUncoveredPaths.length} changed source file(s) have nothing covering them`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
