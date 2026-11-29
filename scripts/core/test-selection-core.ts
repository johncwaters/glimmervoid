import { readImportsMap } from '../../server/change-map/core/change-map-core.ts';
import { buildImportGraph, extractImportSpecifiers, extractTypeOnlySpecifiers, originByDependentPath } from '../../server/core/import-graph-core.ts';

const FULL_SUITE_RATIO_CAP = 0.5;
const ISOLATE_HOME_PATH = 'tests/helpers/isolate-home.ts';
const FIXTURES_PREFIX = 'tests/fixtures/';
const GATES_PREFIX = 'tests/gates/';
const PUBLIC_PREFIX = 'public/';
const HARNESS_BROWSER_PREFIX = 'harness/browser/';
const COVERING_ENTRY_PATHS: readonly string[] = ['harness/browser/harness.ts', 'public/app.ts'];
const PRODUCT_SOURCE_PATH = /^(?:server|session|detection|notifications|shared|public|mcp|cloud|bin|scripts)\/.*(?<!\.d)\.(?:ts|tsx|mjs|js)$/;
const SERVED_MODULE_URL_LITERAL = /['"`]\/([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs))['"`]/g;

const GLOBAL_TEST_INFRASTRUCTURE_PATHS: readonly string[] = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  ISOLATE_HOME_PATH,
];

const FIXTURE_PATH_PATTERN = /(?:tests\/)?fixtures\/([A-Za-z0-9._/-]+)/g;
const FIXTURE_JOIN_PATTERN = /['"]fixtures['"]\s*,\s*['"]([A-Za-z0-9._-]+)['"]/g;
const FIXTURE_FILENAME_PATTERN = /['"]([A-Za-z0-9._-]+\.(?:jsonl|json|txt|toml|pptx|py|go|rs|scip|md|yaml|yml|ts|js))['"]/g;
const FIXTURE_DIR_TOKEN = /['"]fixtures['"]|(?:tests\/)?fixtures\b/;
const PURE_NODE_BUILTINS: ReadonlySet<string> = new Set(
  ['assert', 'assert/strict', 'test', 'path', 'path/posix', 'url', 'util', 'crypto', 'buffer', 'events', 'string_decoder', 'timers', 'timers/promises', 'querystring', 'zlib'].map(
    (builtinName) => `node:${builtinName}`,
  ),
);
const PURE_PACKAGES: ReadonlySet<string> = new Set(['zod', 'solid-js', '@solidjs/web', 'croner']);
const CONTINUITY_CASE_FILE = /^public\/state\/(?:actions|collections)\/([^/]+)\.ts$/;
const CONTINUITY_SHARED_PATH = /^(?:public\/state\/|shared\/contracts\/control\/|server\/control\/|harness\/browser\/continuity)|^public\/.*\.tsx$/;

interface SelectedTest {
  testFile: string;
  reasons: readonly string[];
}

interface TestSelectionInput {
  changedPaths: readonly string[];
  testFiles: readonly string[];
  gateTestFiles: readonly string[];
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>;
  filesByFixtureKey?: ReadonlyMap<string, readonly string[]>;
  fullSuiteRatioCap?: number;
  coveringRoots?: readonly string[];
}

interface TestSelectionResult {
  selected: SelectedTest[];
  escalatedToFullSuite: boolean;
  escalationReason: string | null;
  uncoveredPaths: string[];
  changedPublicFolders: string[];
}

interface RepoImportGraph {
  specifiersByPath: Map<string, string[]>;
  dependentsByPath: Map<string, Set<string>>;
}

type ImportsCounted = 'all' | 'runtime';

function specifiersCountedIn(sourceText: string, importsCounted: ImportsCounted): string[] {
  const specifiers = extractImportSpecifiers(sourceText);
  if (importsCounted === 'all') return specifiers;
  const typeOnlySpecifiers = new Set(extractTypeOnlySpecifiers(sourceText));
  return specifiers.filter((specifier) => !typeOnlySpecifiers.has(specifier));
}

function repoImportGraphOf({
  sourceTextByPath,
  importlessPaths,
  packageJsonText,
  importsCounted = 'all',
}: {
  sourceTextByPath: ReadonlyMap<string, string>;
  importlessPaths: readonly string[];
  packageJsonText: string;
  importsCounted?: ImportsCounted;
}): RepoImportGraph {
  const specifiersByPath = new Map<string, string[]>(importlessPaths.map((importlessPath) => [importlessPath, []]));
  for (const [sourcePath, sourceText] of sourceTextByPath) {
    specifiersByPath.set(sourcePath, sourcePath === ISOLATE_HOME_PATH ? [] : specifiersCountedIn(sourceText, importsCounted));
  }
  const { dependentsByPath } = buildImportGraph({ specifiersByPath, importsMap: readImportsMap(packageJsonText) });
  return { specifiersByPath, dependentsByPath };
}

function packageNameOf(packageSpecifier: string): string {
  const segments = packageSpecifier.split('/');
  return packageSpecifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? packageSpecifier);
}

function namesModuleOutsidePureSets(specifier: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('#')) return false;
  if (specifier.startsWith('node:')) return !PURE_NODE_BUILTINS.has(specifier);
  return !PURE_PACKAGES.has(packageNameOf(specifier));
}

function pureUnitTestsIn({
  testFiles,
  specifiersByPath,
  dependentsByPath,
}: {
  testFiles: readonly string[];
  specifiersByPath: ReadonlyMap<string, readonly string[]>;
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>;
}): string[] {
  const pathsNamingOtherModules = [...specifiersByPath].filter(([, specifiers]) => specifiers.some(namesModuleOutsidePureSets)).map(([sourcePath]) => sourcePath);
  const pathsReachingOtherModules = originByDependentPath(dependentsByPath, pathsNamingOtherModules);
  return testFiles.filter((testFile) => !pathsReachingOtherModules.has(testFile)).sort();
}

type ContinuitySelection =
  | { kind: 'none' }
  | { kind: 'cases'; caseNames: string[] }
  | { kind: 'whole'; causedBy: string };

function selectContinuityCases(
  changedPaths: readonly string[],
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ContinuitySelection {
  const sortedChangedPaths = [...new Set(changedPaths)].sort();
  const sharedPath = sortedChangedPaths.find((changedPath) => !CONTINUITY_CASE_FILE.test(changedPath) && CONTINUITY_SHARED_PATH.test(changedPath));
  if (sharedPath !== undefined) return { kind: 'whole', causedBy: sharedPath };
  const caseNames = new Set<string>();
  for (const changedOrDependentPath of originByDependentPath(dependentsByPath, sortedChangedPaths).keys()) {
    const caseName = CONTINUITY_CASE_FILE.exec(changedOrDependentPath)?.[1];
    if (caseName !== undefined) caseNames.add(caseName);
  }
  if (caseNames.size === 0) return { kind: 'none' };
  return { kind: 'cases', caseNames: [...caseNames].sort() };
}

function globalInfrastructureTriggerOf(changedPaths: readonly string[]): string | null {
  const triggerSet = new Set(GLOBAL_TEST_INFRASTRUCTURE_PATHS);
  return changedPaths.find((changedPath) => triggerSet.has(changedPath)) ?? null;
}

function changedPublicFoldersOf(changedPaths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const changedPath of changedPaths) {
    if (!changedPath.startsWith(PUBLIC_PREFIX)) continue;
    const segments = changedPath.split('/');
    if (segments.length < 3) continue;
    folders.add(`${PUBLIC_PREFIX}${segments[1]}`);
  }
  return [...folders].sort();
}

function fixtureLookupKeysOf(changedPath: string): string[] {
  if (!changedPath.startsWith(FIXTURES_PREFIX)) return [];
  const relativeFixture = changedPath.slice(FIXTURES_PREFIX.length);
  const segments = relativeFixture.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return [];
  const firstSegment = segments[0];
  const basename = segments[segments.length - 1];
  return [...new Set([`${FIXTURES_PREFIX}${relativeFixture}`, `${FIXTURES_PREFIX}${firstSegment}`, `basename:${basename}`])];
}

function extractFixtureKeys(sourceText: string): string[] {
  const keys = new Set<string>();
  const mentionsFixtures = FIXTURE_DIR_TOKEN.test(sourceText);
  if (mentionsFixtures) {
    for (const match of sourceText.matchAll(FIXTURE_PATH_PATTERN)) {
      const matchedPath = match[1].replace(/\/+$/, '');
      if (!matchedPath) continue;
      keys.add(`${FIXTURES_PREFIX}${matchedPath}`);
      const firstSegment = matchedPath.split('/')[0];
      if (firstSegment) keys.add(`${FIXTURES_PREFIX}${firstSegment}`);
    }
    for (const match of sourceText.matchAll(FIXTURE_JOIN_PATTERN)) {
      keys.add(`${FIXTURES_PREFIX}${match[1]}`);
    }
  }
  for (const match of sourceText.matchAll(FIXTURE_FILENAME_PATTERN)) {
    keys.add(`basename:${match[1]}`);
  }
  return [...keys];
}

function pathsReachedFrom(
  dependentsByPath: ReadonlyMap<string, ReadonlySet<string>>,
  rootPaths: readonly string[],
): Set<string> {
  const importsByDependent = new Map<string, string[]>();
  for (const [importedPath, dependents] of dependentsByPath) {
    for (const dependentPath of dependents) {
      const imported = importsByDependent.get(dependentPath) ?? [];
      imported.push(importedPath);
      importsByDependent.set(dependentPath, imported);
    }
  }
  const visited = new Set<string>(rootPaths);
  const queue = [...rootPaths];
  for (let index = 0; index < queue.length; index++) {
    const currentPath = queue[index];
    for (const importedPath of importsByDependent.get(currentPath) ?? []) {
      if (visited.has(importedPath)) continue;
      visited.add(importedPath);
      queue.push(importedPath);
    }
  }
  return visited;
}

function harnessNamedPublicPathsIn(harnessSourceTexts: Iterable<string>, publicPaths: ReadonlySet<string>): string[] {
  const namedPublicPaths = new Set<string>();
  for (const harnessSourceText of harnessSourceTexts) {
    for (const match of harnessSourceText.matchAll(SERVED_MODULE_URL_LITERAL)) {
      const publicPath = `${PUBLIC_PREFIX}${match[1]}`;
      if (publicPaths.has(publicPath)) namedPublicPaths.add(publicPath);
    }
  }
  return [...namedPublicPaths].sort();
}

function coveringRootsOf({
  sourceTextByPath,
  testFiles,
  gateTestFiles,
  pendingPureTests,
}: {
  sourceTextByPath: ReadonlyMap<string, string>;
  testFiles: readonly string[];
  gateTestFiles: readonly string[];
  pendingPureTests: readonly string[];
}): string[] {
  const pendingPureTestSet = new Set(pendingPureTests);
  const publicPaths = new Set([...sourceTextByPath.keys()].filter((sourcePath) => sourcePath.startsWith(PUBLIC_PREFIX)));
  const harnessSourceTexts = [...sourceTextByPath].filter(([sourcePath]) => sourcePath.startsWith(HARNESS_BROWSER_PREFIX)).map(([, sourceText]) => sourceText);
  return [
    ...new Set([
      ...gateTestFiles,
      ...testFiles.filter((testFile) => !pendingPureTestSet.has(testFile)),
      ...COVERING_ENTRY_PATHS,
      ...harnessNamedPublicPathsIn(harnessSourceTexts, publicPaths),
    ]),
  ].sort();
}

function fullSuiteSelection(testFiles: readonly string[], gateTestFiles: readonly string[], reason: string, changedPublicFolders: string[]): TestSelectionResult {
  const allTests = [...new Set([...gateTestFiles, ...testFiles])].sort();
  return {
    selected: allTests.map((testFile) => ({ testFile, reasons: [reason] })),
    escalatedToFullSuite: true,
    escalationReason: reason,
    uncoveredPaths: [],
    changedPublicFolders,
  };
}

function selectCoveringTests({
  changedPaths,
  testFiles,
  gateTestFiles,
  dependentsByPath,
  filesByFixtureKey = new Map(),
  fullSuiteRatioCap = FULL_SUITE_RATIO_CAP,
  coveringRoots = testFiles,
}: TestSelectionInput): TestSelectionResult {
  const uniqueChanged = [...new Set(changedPaths)].sort();
  const changedPublicFolders = changedPublicFoldersOf(uniqueChanged);
  if (uniqueChanged.length === 0) {
    return { selected: [], escalatedToFullSuite: false, escalationReason: null, uncoveredPaths: [], changedPublicFolders };
  }

  const infrastructureTrigger = globalInfrastructureTriggerOf(uniqueChanged);
  if (infrastructureTrigger !== null) {
    return fullSuiteSelection(testFiles, gateTestFiles, `${infrastructureTrigger} changed (global test infrastructure)`, changedPublicFolders);
  }

  const sortedTestFiles = [...testFiles].sort();
  const changedOriginByPath = originByDependentPath(dependentsByPath, uniqueChanged);
  const coveringRootSet = new Set(coveringRoots);
  const coveredOrigins = new Set<string>();
  const reasonsByTest = new Map<string, string[]>();

  const recordReason = (testFile: string, reason: string, origin: string) => {
    const existing = reasonsByTest.get(testFile) ?? [];
    if (!existing.includes(reason)) existing.push(reason);
    reasonsByTest.set(testFile, existing);
    if (coveringRootSet.has(testFile)) coveredOrigins.add(origin);
  };

  for (const testFile of sortedTestFiles) {
    const origin = changedOriginByPath.get(testFile);
    if (origin !== undefined) {
      recordReason(testFile, origin === testFile ? `${testFile} changed` : `imports ${origin}`, origin);
    }
  }

  for (const changedPath of uniqueChanged) {
    if (changedPath.startsWith(GATES_PREFIX)) {
      coveredOrigins.add(changedPath);
      continue;
    }
    const fixtureOwners = new Set<string>();
    for (const fixtureKey of fixtureLookupKeysOf(changedPath)) {
      for (const ownerFile of filesByFixtureKey.get(fixtureKey) ?? []) fixtureOwners.add(ownerFile);
    }
    if (fixtureOwners.size === 0) continue;
    const dependentOrigins = originByDependentPath(dependentsByPath, fixtureOwners);
    for (const testFile of sortedTestFiles) {
      if (!dependentOrigins.has(testFile)) continue;
      recordReason(testFile, `reads fixture ${changedPath}`, changedPath);
    }
  }

  const selected: SelectedTest[] = [...reasonsByTest.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([testFile, reasons]) => ({ testFile, reasons }));

  const potentiallyUncovered = uniqueChanged.filter((changedPath) => !coveredOrigins.has(changedPath));
  const reachedByCoveringRoot = potentiallyUncovered.length === 0 ? new Set<string>() : pathsReachedFrom(dependentsByPath, coveringRoots);
  const uncoveredPaths = potentiallyUncovered.filter((changedPath) => !reachedByCoveringRoot.has(changedPath));

  if (testFiles.length > 0 && selected.length / testFiles.length >= fullSuiteRatioCap) {
    const percent = Math.round((selected.length / testFiles.length) * 100);
    const capPercent = Math.round(fullSuiteRatioCap * 100);
    const reason = `${selected.length}/${testFiles.length} non-gate tests (${percent}%) reached by diff (cap ${capPercent}%)`;
    return { ...fullSuiteSelection(testFiles, gateTestFiles, reason, changedPublicFolders), uncoveredPaths };
  }

  return { selected, escalatedToFullSuite: false, escalationReason: null, uncoveredPaths, changedPublicFolders };
}

export {
  ISOLATE_HOME_PATH,
  PRODUCT_SOURCE_PATH,
  coveringRootsOf,
  extractFixtureKeys,
  globalInfrastructureTriggerOf,
  harnessNamedPublicPathsIn,
  pathsReachedFrom,
  pureUnitTestsIn,
  repoImportGraphOf,
  selectContinuityCases,
  selectCoveringTests,
};
export type { ContinuitySelection, SelectedTest, TestSelectionInput, TestSelectionResult };
