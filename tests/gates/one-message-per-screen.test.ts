import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.join(import.meta.dirname, '../..');
const OFFLINE_PAGE_SOURCE = 'public/service-worker.ts';
const PAGE_BODY_CONSTANT = /const (\w+_PAGE_BODY) = `([\s\S]*?)`;/g;
const OFFLINE_PAGE_KIND_COUNT = 3;
const ONE_MESSAGE = /^\s*<h1>[^<]+<\/h1>\s*<p[^>]*>[^<]+<\/p>\s*(?:<a [^>]*>[^<]+<\/a>\s*)?$/;
const MARKUP_WRITING_CALL = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write/;
test('every offline page is one heading, one line of body text and at most one action, per the one message per screen principle', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, OFFLINE_PAGE_SOURCE), 'utf8');
  const pageBodies = [...source.matchAll(PAGE_BODY_CONSTANT)];
  assert.equal(pageBodies.length, OFFLINE_PAGE_KIND_COUNT, `expected ${OFFLINE_PAGE_KIND_COUNT} *_PAGE_BODY constants in ${OFFLINE_PAGE_SOURCE}`);
  assert.deepEqual(pageBodies.filter(([, , markup]) => !ONE_MESSAGE.test(markup)).map(([, constantName]) => constantName), []);
});

test('the offline page script writes no markup, so the markup the gate reads is the whole screen', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, OFFLINE_PAGE_SOURCE), 'utf8'), MARKUP_WRITING_CALL);
});
