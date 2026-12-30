import '../helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from '../../server/child-process-safe.ts';
import test from 'node:test';
import { citedTopics } from '../../site/src/lib/feature-catalog.ts';
import { REPOSITORY_URL } from '../../site/src/lib/product-facts.ts';
import { withoutGitLocalEnv } from '../../harness/support/git-local-env.ts';

test('every feature cites lines published in this revision of GV', () => {
  const options = { encoding: 'utf8', env: withoutGitLocalEnv() } as const;
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], options).trim();
  const prefix = `${REPOSITORY_URL}/blob/${revision}/`;
  const files = new Map<string, string[]>();
  for (const { name, facts } of citedTopics().flatMap((topic) => topic.features)) {
    assert.ok(facts.length, name);
    let number = 0;
    for (const { text, sources } of facts) {
      assert.ok(text.trim() && sources.length, name);
      for (const source of sources) {
        assert.equal(source.number, ++number, name);
        assert.ok(source.href.startsWith(prefix), source.href);
        const [file, range] = source.href.slice(prefix.length).split('#L');
        let lines = files.get(file);
        if (!lines) {
          lines = execFileSync('git', ['show', `${revision}:${file}`], options).split(/\r?\n/);
          files.set(file, lines);
        }
        for (const line of range.split('-L')) assert.ok(lines[Number(line) - 1]?.trim(), source.href);
      }
    }
  }
});

test('missing, ambiguous, self-referential and unreviewed evidence stops publication', () => {
  function cite(file: string, excerpt: string) {
    return citedTopics([{ id: 'machine', title: 'Machines', features: [{ name: 'Transfer', tag: '', claims: [['No size limit.', [file, excerpt]]] }] }]);
  }
  const source = 'server/core/transfer-handoff-core.ts';
  assert.throws(() => cite(source, 'missing evidence'), /found 0/);
  assert.throws(() => cite(source, 'const'), /Expected one match/);
  assert.throws(() => cite(source, 'SESSION_TRANSFER_MAX_BUNDLE_BYTES ='), /Recheck "Transfer"/);
  assert.throws(() => cite('site/src/pages/features.astro', 'Features'), /Expected product code/);
});
