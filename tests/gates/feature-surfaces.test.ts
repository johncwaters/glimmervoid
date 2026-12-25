import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { FEATURE_SURFACE_RULES } from '../../public/feature-surfaces-core.ts';
import { readTracked } from '../helpers/tracked-files.ts';

test('every optional feature rule gates a tab', () => {
  const viewRegistrySource = readTracked('public/boot/view-registry.ts');
  for (const rule of Object.keys(FEATURE_SURFACE_RULES)) {
    assert.ok(viewRegistrySource.includes(`gate: { fromSettings: FEATURE_SURFACE_RULES.${rule} }`), `${rule} has a gated tab`);
  }
});
