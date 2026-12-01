import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SITE_SOURCE = /^site\/src\/.*\.(?:ts|astro)$/;
const TYPE_ONLY_REFERENCE = /\b(?:import|export)\s+type\s[^;'"`]*from\s*'[^']*'|\btypeof\s+import\('[^']*'\)/g;
const QUOTED_SOURCE_PATH = /['"`]((?:\.{1,2}|#shared)\/[^'"`\s]*\.tsx?)(?:\?[^'"`\s]*)?['"`]/g;

function importedSourcePaths(importingPath: string, source: string): string[] {
  return [...source.replaceAll(TYPE_ONLY_REFERENCE, '').matchAll(QUOTED_SOURCE_PATH)].map(([, specifier = '']) => (
    specifier.startsWith('#shared/') ? specifier.slice(1) : path.posix.join(path.posix.dirname(importingPath), specifier)
  ));
}

function componentChainsFrom(sourcePaths: readonly string[], readSource: (sourcePath: string) => string | null): string[] {
  const chainByPath = new Map(sourcePaths.map((sourcePath) => [sourcePath, sourcePath]));
  const componentChains: string[] = [];
  for (const [sourcePath, chain] of chainByPath) {
    const source = sourcePath.endsWith('.ts') || sourcePath.endsWith('.astro') ? readSource(sourcePath) : null;
    if (source === null) continue;
    for (const importedPath of importedSourcePaths(sourcePath, source)) {
      if (chainByPath.has(importedPath)) continue;
      chainByPath.set(importedPath, `${chain} -> ${importedPath}`);
      if (importedPath.endsWith('.tsx')) componentChains.push(`${chain} -> ${importedPath}`);
    }
  }
  return componentChains;
}

function readRepoSource(sourcePath: string): string | null {
  return fs.existsSync(path.join(REPO_ROOT, sourcePath)) ? readTracked(sourcePath) : null;
}

test('the site, which has no Solid compiler, imports no .tsx component', () => {
  assert.deepEqual(componentChainsFrom(trackedFiles(SITE_SOURCE), readRepoSource), []);
});

test('site-imports-no-tsx gate reports a component reached through another module', () => {
  const sourceByPath = new Map([
    ['site/src/a.astro', "<p>Runs `claude</p><script src='./Direct.tsx'></script>\nimport { banner } from '../../public/banner.ts';"],
    ['public/banner.ts', "import { text } from '#shared/text.ts';\nimport type { Model } from './Model.tsx';\nvoid import(`./Lazy.tsx`);"],
    ['shared/text.ts', "import { mount } from '../public/Line.tsx';"],
  ]);
  assert.deepEqual(componentChainsFrom(['site/src/a.astro'], (sourcePath) => sourceByPath.get(sourcePath) ?? null), [
    'site/src/a.astro -> site/src/Direct.tsx',
    'site/src/a.astro -> public/banner.ts -> public/Lazy.tsx',
    'site/src/a.astro -> public/banner.ts -> shared/text.ts -> public/Line.tsx',
  ]);
});
