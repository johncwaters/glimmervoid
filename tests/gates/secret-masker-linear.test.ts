import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { maskSecrets } from '../../shared/secret-patterns.ts';

const PATTERN_SOURCE = fs.readFileSync(new URL('../../shared/secret-patterns.ts', import.meta.url), 'utf8');
const ADVERSARIAL_INPUT_CHARS = 100 * 1024;
const MAX_MASKING_MS = 60;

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
  const alternationRun = alternationWordsIn(literals).join('');
  const inputsByLabel = new Map<string, string>();
  for (const word of wordsIn(literals)) {
    inputsByLabel.set(`"${word}-" repeated`, repeatedToSize(`${word}-`));
    inputsByLabel.set(`"${word}." repeated`, repeatedToSize(`${word}.`));
    inputsByLabel.set(`"-${word}" then a long gap`, ` -${word}${repeatedToSize(' ')}`);
    inputsByLabel.set(`"${word}" then a run of alternation words`, ` ${word} ${repeatedToSize(alternationRun)}`);
    inputsByLabel.set(`"${word}=${word}\\\":" repeated`, repeatedToSize(`${word}=${word}\\\":`));
  }
  return inputsByLabel;
}

test('every secret pattern masks a 100 KB adversarial input in linear time', () => {
  const slowInputs: string[] = [];
  for (const [label, text] of adversarialInputsByLabel()) {
    const cpuAtStart = process.cpuUsage();
    maskSecrets(text);
    const { user, system } = process.cpuUsage(cpuAtStart);
    const elapsedMs = (user + system) / 1000;
    if (elapsedMs > MAX_MASKING_MS) slowInputs.push(`${label}: ${Math.round(elapsedMs)} ms`);
  }
  assert.deepEqual(slowInputs, [], `shared/secret-patterns.ts backtracks on these inputs; anchor each pattern so a run is tried once`);
});
