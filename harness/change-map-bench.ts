import { performance } from 'node:perf_hooks';

import {
  BLAST_RADIUS_VISITS_PER_STEP,
  IMPORT_GRAPH_PATHS_PER_STEP,
  buildImportGraphSteps,
  computeBlastRadiusSteps,
} from '../server/core/import-graph-core.ts';
import type { ImportGraph } from '../server/core/import-graph-core.ts';
import type { BlastRadiusFact } from '../shared/contracts/change-map.ts';
import { CHANGE_MAP_LIST_CAP } from '../shared/contracts/change-map.ts';

const SLICE_BUDGET_MS = 100;
const SOURCE_FILE_COUNT = 60000;
const CHANGED_FILE_COUNT = 8000;
const IMPORTS_PER_FILE = 4;
const HUB_FILE_COUNT = 40;
const TEST_FILE_SHARE = 7;
const MAX_DEPTH = 6;
const TEST_PATH = /(^|\/)(tests|test|__tests__)\/|(^|\/)spec\/.*[.]rb$|[.](test|spec)[.][^/]*$|(^|\/)(test_[^/]*|[^/]*_test|conftest)[.]py$|_test[.]go$|_spec[.]rb$|(^|\/)src\/[A-Za-z]+Test\/|_test[.]exs$|(^|\/)[^/]*[.]Tests?\/.*[.]cs$/;

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function sourcePathOf(index: number): string {
  return index % TEST_FILE_SHARE === 0 ? `src/m${index}.test.ts` : `src/m${index}.ts`;
}

function specifierOf(index: number): string {
  return index % TEST_FILE_SHARE === 0 ? `./m${index}.test` : `./m${index}`;
}

function syntheticRepo(): { specifiersByPath: Map<string, string[]>; changedPaths: string[] } {
  const random = seededRandom(7);
  const specifiersByPath = new Map<string, string[]>();
  for (let index = 0; index < SOURCE_FILE_COUNT; index++) {
    const specifiers: string[] = [];
    for (let importIndex = 0; importIndex < IMPORTS_PER_FILE && index > HUB_FILE_COUNT; importIndex++) {
      const importsHub = random() < 0.25;
      const importedIndex = importsHub ? Math.floor(random() * HUB_FILE_COUNT) : Math.floor(random() * index);
      specifiers.push(specifierOf(importedIndex));
    }
    specifiersByPath.set(sourcePathOf(index), specifiers);
  }
  const changedPaths = Array.from({ length: CHANGED_FILE_COUNT }, () => sourcePathOf(Math.floor(random() * SOURCE_FILE_COUNT)));
  return { specifiersByPath, changedPaths };
}

function drainTimed<Value>(steps: Generator<void, Value>): { value: Value; totalMs: number; longestSliceMs: number; sliceCount: number } {
  let totalMs = 0;
  let longestSliceMs = 0;
  let sliceCount = 0;
  for (;;) {
    const startedAtMs = performance.now();
    const next = steps.next();
    const sliceMs = performance.now() - startedAtMs;
    totalMs += sliceMs;
    sliceCount++;
    longestSliceMs = Math.max(longestSliceMs, sliceMs);
    if (next.done) return { value: next.value, totalMs, longestSliceMs, sliceCount };
  }
}

function referenceTransitiveDependents(graph: ImportGraph, changedPath: string): Set<string> {
  const visitedPaths = new Set([changedPath]);
  const queuedPaths = [{ repoPath: changedPath, depth: 0 }];
  const expandedPackageKeys = new Set<string>();
  for (let index = 0; index < queuedPaths.length; index++) {
    const { repoPath, depth } = queuedPaths[index];
    if (depth >= MAX_DEPTH) continue;
    const unexpandedPackageKeys = (graph.packageKeysByPath.get(repoPath) ?? []).filter((packageKey) => !expandedPackageKeys.has(packageKey));
    for (const packageKey of unexpandedPackageKeys) expandedPackageKeys.add(packageKey);
    const packageDependents = unexpandedPackageKeys.flatMap((packageKey) => [...(graph.dependentsByPackage.get(packageKey) ?? [])]);
    for (const dependentPath of [...(graph.dependentsByPath.get(repoPath) ?? []), ...packageDependents]) {
      if (visitedPaths.has(dependentPath)) continue;
      visitedPaths.add(dependentPath);
      queuedPaths.push({ repoPath: dependentPath, depth: depth + 1 });
    }
  }
  visitedPaths.delete(changedPath);
  return visitedPaths;
}

function referenceFactOf(graph: ImportGraph, changedPath: string): { transitiveDependentCount: number; dependentTests: string[]; dependentTestCount: number } {
  const transitiveDependents = referenceTransitiveDependents(graph, changedPath);
  const dependentTests = [...transitiveDependents].filter((repoPath) => TEST_PATH.test(repoPath)).sort();
  return { transitiveDependentCount: transitiveDependents.size, dependentTests: dependentTests.slice(0, CHANGE_MAP_LIST_CAP), dependentTestCount: dependentTests.length };
}

function withSyntheticPackage(graph: ImportGraph): ImportGraph {
  const packageFiles = [...graph.dependentsByPath.keys()].slice(100, 160);
  const packageDependents = new Set([...graph.dependentsByPath.keys()].slice(5000, 5400));
  return {
    dependentsByPath: graph.dependentsByPath,
    dependentsByPackage: new Map([...graph.dependentsByPackage, ['bench-package', packageDependents]]),
    packageKeysByPath: new Map([...graph.packageKeysByPath, ...packageFiles.map((packagePath): [string, string[]] => [packagePath, ['bench-package']])]),
  };
}

function mismatchesAgainstReference(graph: ImportGraph, facts: readonly BlastRadiusFact[], sampledPaths: readonly string[]): string[] {
  const factByPath = new Map(facts.map((fact) => [fact.path, fact]));
  const mismatches: string[] = [];
  for (const changedPath of sampledPaths) {
    const fact = factByPath.get(changedPath);
    const expected = referenceFactOf(graph, changedPath);
    const isExpectedAbsent = expected.dependentTestCount === 0 && (graph.dependentsByPath.get(changedPath)?.size ?? 0) === 0 && (graph.packageKeysByPath.get(changedPath) ?? []).length === 0;
    if (!fact && (isExpectedAbsent || TEST_PATH.test(changedPath))) continue;
    const actual = fact ? { transitiveDependentCount: fact.transitiveDependentCount, dependentTests: fact.dependentTests, dependentTestCount: fact.dependentTestCount } : null;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) mismatches.push(changedPath);
  }
  return mismatches;
}

function main(): void {
  const { specifiersByPath, changedPaths } = syntheticRepo();
  const graphRun = drainTimed(buildImportGraphSteps({ specifiersByPath, importsMap: {} }, IMPORT_GRAPH_PATHS_PER_STEP));
  const graph = withSyntheticPackage(graphRun.value);
  const packagePaths = [...graph.packageKeysByPath.keys()].slice(0, 20);
  const blastRun = drainTimed(computeBlastRadiusSteps({ repoName: 'bench', graph, changedPaths: [...changedPaths, ...packagePaths], maxDepth: MAX_DEPTH }, BLAST_RADIUS_VISITS_PER_STEP));
  const sampledPaths = [...new Set(changedPaths)].slice(0, 400).concat(packagePaths);
  const mismatches = mismatchesAgainstReference(graph, blastRun.value, sampledPaths);
  const rows = [
    ['buildImportGraph', graphRun],
    ['computeBlastRadius', blastRun],
  ] as const;
  for (const [label, run] of rows) {
    console.log(`${label}: ${Math.round(run.totalMs)} ms total, longest slice ${Math.round(run.longestSliceMs)} ms over ${run.sliceCount} slices`);
  }
  console.log(`facts ${blastRun.value.length}, reference mismatches ${mismatches.length} of ${sampledPaths.length} sampled`);
  const overBudget = rows.filter(([, run]) => run.longestSliceMs > SLICE_BUDGET_MS).map(([label]) => label);
  if (mismatches.length > 0) console.error(`facts differ from the reference for: ${mismatches.slice(0, 5).join(', ')}`);
  if (overBudget.length > 0) console.error(`slice over ${SLICE_BUDGET_MS} ms in: ${overBudget.join(', ')}`);
  process.exitCode = mismatches.length > 0 || overBudget.length > 0 ? 1 : 0;
}

main();
