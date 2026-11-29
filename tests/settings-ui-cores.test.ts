import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideDraftKeydown,
} from '../public/settings/settings-view-core.ts';

test('decideDraftKeydown guards IME composition on Enter and distinguishes multiline Shift+Enter', () => {
  assert.equal(decideDraftKeydown('Enter', false, true, 13, false), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 229, false), 'ignore');
  assert.equal(decideDraftKeydown('Process', false, false, 229, false), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 13, false), 'commit');
  assert.equal(decideDraftKeydown('Enter', true, false, 13, true), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 13, true), 'commit');
  assert.equal(decideDraftKeydown('Escape', false, false, 27, false), 'restore');
});
