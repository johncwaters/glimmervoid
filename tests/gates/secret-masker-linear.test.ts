import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { maskSecrets } from '../../shared/secret-patterns.ts';

const PATTERN_SOURCE = fs.readFileSync(new URL('../../shared/secret-patterns.ts', import.meta.url), 'utf8');
const ADVERSARIAL_INPUT_CHARS = 100 * 1024;
const MAX_MASKING_MS = 500;
const FILLERS = [' ', '\t', '.', '-', '=', '_', 'a', '0', '/', ':', '"', '+'];
const GAP_FILLERS = [' ', '\t', '=', '-'];
const LEADS = ['', '-'];

function patternLiteralsIn(source: string): string {
  return (source.match(/'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/(?![/*])(?:\\.|[^/\\\n])+\/[gimsuy]*/g) ?? []).join(' ');
}

function wordsIn(text: string): string[] {
  return [...new Set(text.replace(/\\[A-Za-z]|\$\{[A-Z_]+\}|\[(?:\\.|[^\]\\])*\]/g, ' ').match(/[A-Za-z][A-Za-z0-9_-]+/g) ?? [])];
}

function alternationWordsIn(literals: string): string[] {
  return wordsIn([...literals.matchAll(/\(\?:([^()]*\|[^()]*)\)/g)].map((group) => group[1]).join(' '));
}

function repeatedToSize(unit: string): string {
  return unit.repeat(Math.ceil(ADVERSARIAL_INPUT_CHARS / unit.length));
}

function adversarialInputsByLabel(): Map<string, string> {
  const literals = patternLiteralsIn(PATTERN_SOURCE);
  const seeds = wordsIn(literals);
  const runWords = alternationWordsIn(literals);
  const inputsByLabel = new Map<string, string>();
  for (const first of [...FILLERS, ...seeds]) {
    for (const filler of FILLERS) inputsByLabel.set(`repeated ${JSON.stringify(first + filler)}`, repeatedToSize(first + filler));
  }
  for (const seed of seeds) {
    for (const lead of LEADS) {
      for (const filler of GAP_FILLERS) inputsByLabel.set(`${JSON.stringify(lead + seed)} then a run of ${JSON.stringify(filler)}`, ` ${lead}${seed}${repeatedToSize(filler)}`);
    }
    for (const runWord of runWords) inputsByLabel.set(`${JSON.stringify(seed)} then a run of ${JSON.stringify(runWord)}`, ` ${seed} ${repeatedToSize(runWord)}`);
  }
  return inputsByLabel;
}

test('every secret pattern masks a 100 KB adversarial input in linear time', () => {
  const slowInputs: string[] = [];
  for (const [label, text] of adversarialInputsByLabel()) {
    const startedAt = performance.now();
    maskSecrets(text);
    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs > MAX_MASKING_MS) slowInputs.push(`${label}: ${Math.round(elapsedMs)} ms`);
  }
  assert.deepEqual(slowInputs, [], `shared/secret-patterns.ts backtracks on these inputs; anchor each pattern so a run is tried once`);
});
