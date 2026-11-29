import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '../..');
const SOURCE_FILE = /\.(m?[jt]sx?|c[jt]s)$/;
const KOBALTE_PACKAGE_NAME = /@kobalte[\\/]+core/;
const KOBALTE_HOME = 'public/ui/';
const THIS_GATE = 'tests/gates/kobalte-boundary.test.ts';

function trackedSourceFiles(): string[] {
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  return listed.split('\n').filter((relativePath) => SOURCE_FILE.test(relativePath) && fs.existsSync(path.join(ROOT, relativePath)));
}

test('only public/ui/ names @kobalte/core, so views use the wrapped primitives', () => {
  const files = trackedSourceFiles();
  assert.ok(files.some((file) => file.startsWith(KOBALTE_HOME)), 'public/ui has no sources, so the gate would pass vacuously');
  const offenders = files
    .filter((file) => !file.startsWith(KOBALTE_HOME) && file !== THIS_GATE)
    .filter((file) => KOBALTE_PACKAGE_NAME.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(offenders, [], `Import a public/ui/ primitive instead of @kobalte/core (a static, dynamic or file-path import all count):\n  ${offenders.join('\n  ')}`);
});
