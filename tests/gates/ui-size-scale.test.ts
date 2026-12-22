import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';

const REPO_ROOT = path.join(import.meta.dirname, '../..');
const readRepoFile = (relativePath: string) => fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
const withoutComments = (stylesheet: string) => stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
const styleBlocks = (markup: string) => [...markup.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
const readStylesheet = (file: string) => withoutComments(file.endsWith('.html') ? styleBlocks(readRepoFile(file)) : readRepoFile(file));

const FROZEN_PREFIXES_BY_FEATURE = readFrozenPathPrefixesByFeature();
const CHECKED_STYLESHEETS = fs.globSync(['public/**/*.css', 'public/index.html'], { cwd: REPO_ROOT })
  .map((stylesheetPath) => stylesheetPath.split(path.sep).join('/'))
  .filter((stylesheetPath) => frozenFeatureOfPath(stylesheetPath, FROZEN_PREFIXES_BY_FEATURE) === null)
  .sort();

const SPACING_PROPERTY = /^(?:(?:padding|margin)(?:-[a-z]+)*|gap|row-gap|column-gap)$/;
const SIZE_CUSTOM_PROPERTY = /^--(?:type-[a-z0-9-]+|[a-z0-9-]+-size)$/;
const RADIUS_PROPERTY = /^border(?:-[a-z]+)*-radius$/;
const PX_LITERAL = /-?\d*\.?\d+px\b/g;
const BORDER_WIDTH_SUBTRACTED = /-\s+1px\b/g;
const BORDER_OVERLAP_MARGIN = '-1px';
const DISABLED_SELECTOR = /(?<!:not\([^)]*):disabled/;
const ACCENT_MIX = /color-mix\([^;]*(?<!var\(--[a-z-]+,\s*)var\(--accent\)/;
const TOKEN_STYLESHEET = 'public/style.css';
const BLURRED_SHADOW = /(?:^|,)\s*(?:inset\s+)?(?:-?[\d.]+(?:px)?\s+){2}[1-9][\d.]*px/;

interface Declaration {
  file: string;
  selector: string;
  property: string;
  value: string;
}

interface Exemption {
  file: string;
  selector: string;
  declaration: string;
  reason: string;
}

const EXEMPTIONS: Exemption[] = [
  { file: 'public/cassette-keys/cassette-keys.css', selector: '.cassette-key[data-latched]', declaration: 'color: color-mix(in oklab, var(--accent) 35%, var(--text-head))', reason: 'a lit physical key drawn in opaque shades, not a tint over a row' },
  { file: 'public/cassette-keys/cassette-keys.css', selector: '.cassette-key[data-latched] .cassette-key-cap', declaration: 'background: linear-gradient(to top, color-mix(in oklab, var(--accent) 32%, var(--bg-surface)), color-mix(in oklab, var(--accent) 10%, var(--bg-surface)))', reason: 'a lit physical key drawn in opaque shades, not a tint over a row' },
  { file: 'public/cassette-keys/cassette-keys.css', selector: '.cassette-key[data-latched] .cassette-key-cap', declaration: 'box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--accent) 60%, var(--bg-surface))', reason: 'a lit physical key drawn in opaque shades, not a tint over a row' },
  { file: 'public/cassette-keys/cassette-keys.css', selector: '.cassette-key[data-latched] .cassette-key-body::after', declaration: 'background: color-mix(in oklab, var(--accent) 70%, var(--bg-surface))', reason: 'a lit physical key drawn in opaque shades, not a tint over a row' },
  { file: 'public/cassette-keys/cassette-keys.css', selector: '.cassette-key[data-latched] .cassette-key-body::after', declaration: 'border-top-color: color-mix(in oklab, var(--accent) 60%, var(--bg-surface))', reason: 'a lit physical key drawn in opaque shades, not a tint over a row' },
  { file: 'public/chart-readout.css', selector: '.radar-strip-cell[data-selected="true"]', declaration: 'outline: 1px solid var(--text-head)', reason: 'Radar is frozen, and this marks a picked day, not focus' },
  { file: 'public/doc-editor/doc-editor.css', selector: '.doc-markup-card', declaration: 'box-shadow: var(--shadow-md), 0 -2px 6px 6px var(--pen-paper)', reason: 'the second shadow is paper colored, so it clears the text under the card' },
  { file: 'public/onboarding/first-run.css', selector: '.repo-roots-adder-repo-progress', declaration: 'margin-left: 29px', reason: 'starts the progress line under the repository path, past the checkbox' },
  { file: 'public/onboarding/first-run.css', selector: '[data-layout="phone"] .repo-roots-adder-repo-progress', declaration: 'margin-left: 36px', reason: 'starts the progress line under the repository path, past the larger phone checkbox' },
  { file: 'public/ui/keycap.css', selector: '.ui-key-chord[data-look="raised"] > .ui-keycap', declaration: '--keycap-depth: 3px', reason: 'the thickness of the drawn key, which its margin leaves room for' },
];

function bibleSizes(section: 'spacing' | 'radius'): Record<string, number> {
  const block = readRepoFile('brand-bible/shape.yaml').match(new RegExp(`^${section}:\\n((?: {2}.*\\n)+)`, 'm'))?.[1] ?? '';
  return Object.fromEntries([...block.matchAll(/^ {2}([a-z0-9-]+): (\d+)$/gm)].map((match) => [match[1], Number(match[2])]));
}

const SPACING_SCALE_PX = new Set([0, ...Object.values(bibleSizes('spacing'))]);
const ROOT_STYLESHEET = readRepoFile(TOKEN_STYLESHEET);
const LITERAL_RADII = new Set(Object.entries(bibleSizes('radius')).filter(([token]) => !ROOT_STYLESHEET.includes(`--${token}:`)).map(([, sizePx]) => `${sizePx}px`));

function declarationsOf(file: string): Declaration[] {
  return [...readStylesheet(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((rule) => {
    const selector = rule[1].slice(rule[1].lastIndexOf(';') + 1).trim();
    return rule[2]
      .split(';')
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.includes(':'))
      .map((chunk) => {
        const colon = chunk.indexOf(':');
        return { file, selector, property: chunk.slice(0, colon).trim(), value: chunk.slice(colon + 1).trim() };
      });
  });
}

const declarations = CHECKED_STYLESHEETS.flatMap(declarationsOf);
const SPACING_CUSTOM_PROPERTIES = new Set(declarations
  .filter(({ property }) => SPACING_PROPERTY.test(property))
  .flatMap(({ value }) => [...value.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]))
  .filter((customProperty) => !SIZE_CUSTOM_PROPERTY.test(customProperty)));
const describe = (declaration: Declaration) => `${declaration.file} ${declaration.selector} { ${declaration.property}: ${declaration.value} }`;
const exemptionFor = (declaration: Declaration) =>
  EXEMPTIONS.find((exemption) => exemption.file === declaration.file && exemption.selector === declaration.selector && exemption.declaration === `${declaration.property}: ${declaration.value}`);

function isSpacingOffScale({ property, value }: Declaration): boolean {
  if (!SPACING_PROPERTY.test(property) && !SPACING_CUSTOM_PROPERTIES.has(property)) return false;
  return [...value.replace(BORDER_WIDTH_SUBTRACTED, '').matchAll(PX_LITERAL)]
    .map((match) => match[0])
    .filter((literal) => !(literal === BORDER_OVERLAP_MARGIN && property.startsWith('margin')))
    .some((literal) => !SPACING_SCALE_PX.has(Math.abs(Number.parseFloat(literal))));
}

const isRadiusOffScale = ({ property, value }: Declaration) => RADIUS_PROPERTY.test(property) && [...value.replace(BORDER_WIDTH_SUBTRACTED, '').matchAll(PX_LITERAL)].some((match) => !LITERAL_RADII.has(match[0]));
const isDisabledOpacityOff = ({ selector, property, value }: Declaration) => property === 'opacity' && DISABLED_SELECTOR.test(selector) && value !== '0.4';
const isFocusRingOff = ({ property, value }: Declaration) => /^outline(?:-width)?$/.test(property) && [...value.matchAll(PX_LITERAL)].some((match) => match[0] !== '2px');
const isShadowRaw = ({ property, value }: Declaration) => property === 'box-shadow' && BLURRED_SHADOW.test(value);
const isTokenDefinition = ({ file, selector, property }: Declaration) => file === TOKEN_STYLESHEET && selector === ':root' && property.startsWith('--');
const isAccentMixRaw = (declaration: Declaration) => ACCENT_MIX.test(declaration.value) && !isTokenDefinition(declaration);

const RULES: Record<string, (declaration: Declaration) => boolean> = {
  'padding, margin and gap sit on the brand bible spacing scale': isSpacingOffScale,
  'corners use a radius token, or the brand bible pill and round sizes': isRadiusOffScale,
  'a disabled control fades to 40%': isDisabledOpacityOff,
  'a focus ring is 2px': isFocusRingOff,
  'a blurred shadow comes from a shadow token': isShadowRaw,
  'an accent tint comes from an accent token': isAccentMixRaw,
};

test('the gate reads the shared and the screen stylesheets, and the brand bible sizes parse', () => {
  assert.ok(CHECKED_STYLESHEETS.includes('public/ui/button.css'), 'public/ui/button.css was not scanned');
  assert.ok(CHECKED_STYLESHEETS.includes('public/session-row.css'), 'public/session-row.css was not scanned');
  assert.ok(declarations.some(({ file }) => file === 'public/index.html'), 'the loading screen styles in public/index.html were not scanned');
  assert.ok(SPACING_SCALE_PX.size > 5, 'brand-bible/shape.yaml spacing did not parse');
  assert.ok(LITERAL_RADII.size > 0, 'brand-bible/shape.yaml radius did not parse');
});

for (const [rule, isOff] of Object.entries(RULES)) {
  test(rule, () => {
    assert.deepEqual(declarations.filter((declaration) => isOff(declaration) && !exemptionFor(declaration)).map(describe), []);
  });
}

test('every exemption names a declaration that exists and still breaks a rule', () => {
  const live = new Set(declarations.filter((declaration) => Object.values(RULES).some((isOff) => isOff(declaration))).map(exemptionFor));
  assert.deepEqual(EXEMPTIONS.filter((exemption) => !live.has(exemption)).map((exemption) => `${exemption.file} ${exemption.selector} { ${exemption.declaration} }`), []);
});
