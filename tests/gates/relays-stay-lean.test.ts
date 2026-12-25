import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildImportGraph, extractStaticSpecifiers, originByDependentPath } from '../../server/core/import-graph-core.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const SESSION_CONTRACTS_FILE = 'shared/contracts/session.ts';
const RELAY_SOURCE_PATH = /^(?:session|shared|server)\/.*\.ts$/;
const MODULES_EACH_HOOK_LOADS = [
  'session/hook-relay.ts',
  'session/relay-stdin.ts',
  'session/core/hook-relay-core.ts',
  'session/loopback-post.ts',
  'shared/hook-oversize-core.ts',
  'session/command-hook-relay.ts',
  'session/core/refocus-core.ts',
  'session/statusline-relay.ts',
  'session/hook-tool-relay.ts',
];

const TYPE_ONLY_STATEMENT = /^(?:import|export) type [^;]*;/gm;

function specifiersLoadedAtStartup(sourceText: string): string[] {
  return extractStaticSpecifiers(sourceText.replace(TYPE_ONLY_STATEMENT, ''));
}

test('no module a hook relay loads on every call statically reaches the session contracts, which add tens of milliseconds to each hook', () => {
  const specifiersByPath = new Map(trackedFiles(RELAY_SOURCE_PATH).map((sourcePath): [string, string[]] => [sourcePath, specifiersLoadedAtStartup(readTracked(sourcePath))]));
  for (const requiredPath of [SESSION_CONTRACTS_FILE, ...MODULES_EACH_HOOK_LOADS]) assert.ok(specifiersByPath.has(requiredPath), `${requiredPath} moved: update this gate`);
  const { dependentsByPath } = buildImportGraph({ specifiersByPath, importsMap: {} });
  const modulesLoadingSessionContracts = originByDependentPath(dependentsByPath, [SESSION_CONTRACTS_FILE]);
  assert.ok(modulesLoadingSessionContracts.size > 1, 'the import graph found nothing that loads the session contracts');
  assert.deepEqual(MODULES_EACH_HOOK_LOADS.filter((modulePath) => modulesLoadingSessionContracts.has(modulePath)), []);
});
