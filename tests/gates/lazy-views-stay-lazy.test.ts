import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildImportGraph, extractStaticSpecifiers, extractTypeOnlySpecifiers } from '../../server/core/import-graph-core.ts';
import { readImportsMap } from '../../server/change-map/core/change-map-core.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const VIEW_REGISTRY_FILE = 'public/boot/view-registry.ts';
const LAZY_VIEW_IMPORT = /import\('\.\.\/([^']+)'\)/g;
const PUBLIC_SOURCE_PATH = /^public\/.*\.tsx?$/;
const MINIMUM_LAZY_VIEW_COUNT = 10;

interface ToleratedImport {
  importer: string;
  view: string;
  reason: string;
}

const TOLERATED_IMPORTS: readonly ToleratedImport[] = [
  {
    importer: 'public/board-session/board-session-view.ts',
    view: 'public/whiteboard/boards-view.ts',
    reason: 'both are lazy views, and production builds have passed with this import since 332c197a8',
  },
];

function lazyViewPathsIn(registryText: string): string[] {
  return [...registryText.matchAll(LAZY_VIEW_IMPORT)].map((match) => `public/${match[1]}`);
}

function staticSpecifiersIn(sourceText: string): string[] {
  const typeOnlySpecifiers = new Set(extractTypeOnlySpecifiers(sourceText));
  return extractStaticSpecifiers(sourceText).filter((specifier) => !typeOnlySpecifiers.has(specifier));
}

function lazyViewViolationsIn({
  registryText,
  sourceTextByPath,
  importsMap,
  toleratedImports,
}: {
  registryText: string;
  sourceTextByPath: ReadonlyMap<string, string>;
  importsMap: Record<string, string>;
  toleratedImports: readonly ToleratedImport[];
}): string[] {
  const specifiersByPath = new Map([...sourceTextByPath].map(([sourcePath, sourceText]): [string, string[]] => [sourcePath, staticSpecifiersIn(sourceText)]));
  const { dependentsByPath } = buildImportGraph({ specifiersByPath, importsMap });
  const lazyViewPaths = new Set(lazyViewPathsIn(registryText));
  const isTolerated = (importer: string, view: string) => toleratedImports.some((tolerated) => tolerated.importer === importer && tolerated.view === view);
  const violations: string[] = [];
  for (const view of lazyViewPaths) {
    for (const importer of dependentsByPath.get(view) ?? []) {
      if (isTolerated(importer, view)) continue;
      violations.push(
        `${importer} statically imports the lazy view ${view}, which breaks the production build's lazy chunk (scripts/build.mjs): import its store or core module instead, and load the view through ${VIEW_REGISTRY_FILE}`,
      );
    }
  }
  for (const tolerated of toleratedImports) {
    const isStillImported = lazyViewPaths.has(tolerated.view) && (dependentsByPath.get(tolerated.view)?.has(tolerated.importer) ?? false);
    if (isStillImported) continue;
    violations.push(
      `tests/gates/lazy-views-stay-lazy.test.ts tolerates ${tolerated.importer} statically importing the lazy view ${tolerated.view}, which source no longer holds: remove its entry from TOLERATED_IMPORTS`,
    );
  }
  return violations;
}

test('no public source file statically imports a view the registry loads lazily', () => {
  const registryText = readTracked(VIEW_REGISTRY_FILE);
  const lazyViewCount = lazyViewPathsIn(registryText).length;
  assert.ok(lazyViewCount >= MINIMUM_LAZY_VIEW_COUNT, `${VIEW_REGISTRY_FILE} loads ${lazyViewCount} views through import('../X'), fewer than ${MINIMUM_LAZY_VIEW_COUNT}: update LAZY_VIEW_IMPORT to match how the registry and scripts/build.mjs find lazy views`);
  const sourceTextByPath = new Map(trackedFiles(PUBLIC_SOURCE_PATH).map((sourcePath): [string, string] => [sourcePath, readTracked(sourcePath)]));
  const importsMap = readImportsMap(readTracked('package.json'));
  assert.deepEqual(lazyViewViolationsIn({ registryText, sourceTextByPath, importsMap, toleratedImports: TOLERATED_IMPORTS }), []);
});

test('lazy-views-stay-lazy gate fails on the import that broke the build in ad9d8d6ac and on a stale tolerated pair', () => {
  const violations = lazyViewViolationsIn({
    registryText: "load: () => import('../packs/packs-catalog.ts').then((panel) => panel.view)",
    sourceTextByPath: new Map([
      ['public/settings/SettingsPage.tsx', "// see the 'import' notes\nimport { renderPacksTabLink } from '../packs/packs-catalog.ts';\n"],
      ['public/packs/packs-catalog.ts', 'export function renderPacksTabLink() {}\n'],
    ]),
    importsMap: {},
    toleratedImports: [{ importer: 'public/settings/SettingsPanel.tsx', view: 'public/packs/packs-catalog.ts', reason: 'planted' }],
  });
  assert.equal(violations.length, 2, violations.join('\n'));
  assert.match(violations[0] ?? '', /^public\/settings\/SettingsPage\.tsx statically imports the lazy view public\/packs\/packs-catalog\.ts/);
  assert.match(violations[1] ?? '', /public\/settings\/SettingsPanel\.tsx .*remove its entry/);
});
