import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { styleRulesOf } from '../helpers/css-rules.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const HIDDEN_ATTRIBUTE = /\[\s*hidden\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*))\s*)?(?:\s[is])?\s*\]/gi;

const withoutNegations = (selector: string) => selector.replace(/:not\([^()]*\)/g, '');

function targetsHidden(selector: string): boolean {
  return [...withoutNegations(selector).matchAll(HIDDEN_ATTRIBUTE)].some((match) => (match[1] ?? match[2] ?? match[3] ?? '') !== 'until-found');
}

function deadHiddenRulesIn(repoPath: string): string[] {
  return styleRulesOf(readTracked(repoPath)).flatMap((rule) => {
    if (!rule.selectorChain.some(targetsHidden)) return [];
    const deadDeclarations = rule.declarations.filter((declaration) => declaration !== 'display: none');
    return deadDeclarations.length > 0 ? [`${repoPath}: ${rule.selectorChain.join(' > ')} { ${deadDeclarations.join('; ')} }`] : [];
  });
}

test('a [hidden] rule declares only display: none, since Tailwind preflight forces display none !important on [hidden]', () => {
  const deadRules = trackedFiles(/^public\/.*\.css$/).flatMap(deadHiddenRulesIn);
  assert.deepEqual(deadRules, []);
});
