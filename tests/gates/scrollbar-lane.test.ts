import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { styleRulesOf } from '../helpers/css-rules.ts';
import type { StyleRule } from '../helpers/css-rules.ts';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

type BarSide = 'right' | 'bottom';

interface Stylesheet {
  repoPath: string;
  rules: StyleRule[];
}

const LANE_PX = 8;
const LANE_VARIABLE = '--scrollbar-lane';
const BARS_TAKE_SPACE_CONDITIONS = ['@media (pointer: fine)', '@supports selector(::-webkit-scrollbar)'];
const SIDE_PROPERTIES: Record<BarSide, string[]> = {
  right: ['padding', 'padding-inline', 'padding-inline-end', 'padding-right'],
  bottom: ['padding', 'padding-block', 'padding-block-end', 'padding-bottom'],
};
const SIDE_INDEX_BY_VALUE_COUNT: Record<BarSide, number[]> = { right: [0, 1, 1, 1], bottom: [0, 0, 2, 2] };

function splitOutsideParentheses(text: string, separator: RegExp): string[] {
  const parts = [''];
  let depth = 0;
  for (const character of text) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (depth === 0 && separator.test(character)) {
      parts.push('');
      continue;
    }
    parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

function propertyOf(declaration: string): { name: string; value: string } {
  const colonIndex = declaration.indexOf(':');
  return { name: declaration.slice(0, colonIndex).trim(), value: declaration.slice(colonIndex + 1).replace('!important', '').trim() };
}

const propertiesOf = (rule: StyleRule) => rule.declarations.map(propertyOf);
const selectorOf = (rule: StyleRule) => rule.selectorChain.filter((selector) => !selector.startsWith('@')).join(' ').replace(/\s+/g, ' ');
const isWhereBarsTakeTheirOwnSpace = (rule: StyleRule) => BARS_TAKE_SPACE_CONDITIONS.every((condition) => rule.selectorChain.includes(condition));

function scrolledNamesOf(selector: string, textareaClasses: ReadonlySet<string>): string[] {
  const scrolledElement = splitOutsideParentheses(selector, /[\s>+~]/).at(-1) ?? '';
  const classes = scrolledElement.replace(/:(?:not|has)\(.*\)/, '').match(/\.[\w-]+/g) ?? [];
  const isTextarea = /^(:where\()?textarea\b/.test(scrolledElement) || classes.some((name) => textareaClasses.has(name));
  return isTextarea ? [...classes, 'textarea'] : classes;
}

function textareaClassesInSource(): Set<string> {
  const sources = trackedFiles(/^public\/.*\.tsx?$/).map(readTracked);
  const classLists = sources.flatMap((source) => [...source.matchAll(/el\('textarea', '([\w -]+)'/g)].map((match) => match[1]));
  return new Set(classLists.flatMap((classList) => classList.split(' ')).map((name) => `.${name}`));
}

function barSidesOf(rule: StyleRule): BarSide[] {
  const sides = new Set<BarSide>();
  const isWrapping = rule.declarations.includes('overflow-wrap: anywhere');
  for (const { name, value } of propertiesOf(rule)) {
    if (!/^overflow(-[xy])?$/.test(name) || !/\b(auto|scroll)\b/.test(value)) continue;
    if (name !== 'overflow-x') sides.add('right');
    if (name === 'overflow-x' || (name === 'overflow' && !isWrapping)) sides.add('bottom');
  }
  return [...sides];
}

function valuesWithVariablesFilled(value: string, declaredValuesByVariable: Map<string, string[]>): string[] {
  const start = value.indexOf('var(');
  if (start === -1) return [value];
  let end = start + 4;
  for (let depth = 1; depth > 0 && end < value.length; end += 1) {
    if (value[end] === '(') depth += 1;
    if (value[end] === ')') depth -= 1;
  }
  const [variable, ...fallback] = splitOutsideParentheses(value.slice(start + 4, end - 1), /,/);
  const declaredValues = declaredValuesByVariable.get(variable) ?? [];
  const candidates = fallback.length > 0 ? [...declaredValues, fallback.join(', ')] : declaredValues;
  if (candidates.length === 0) return ['0px'];
  return candidates.flatMap((candidate) => valuesWithVariablesFilled(value.slice(0, start) + candidate + value.slice(end), declaredValuesByVariable));
}

function smallestPx(length: string): number {
  if (/^[\d.]+(px)?$/.test(length)) return parseFloat(length);
  const call = /^(max|clamp)\((.*)\)$/.exec(length);
  if (!call) return 0;
  const argumentPx = splitOutsideParentheses(call[2], /,/).map(smallestPx);
  return call[1] === 'clamp' ? argumentPx[0] : Math.max(...argumentPx);
}

function paddingPxAt(side: BarSide, name: string, value: string): number {
  const lengths = splitOutsideParentheses(value, /\s/);
  if (name === 'padding') return smallestPx(lengths[SIDE_INDEX_BY_VALUE_COUNT[side][lengths.length - 1]] ?? '0');
  return smallestPx(lengths.at(-1) ?? '0');
}

function appliesTo(ruleNames: string[], scrollerNames: string[]): boolean {
  const isBareTextareaRule = ruleNames.length === 1 && ruleNames[0] === 'textarea';
  if (isBareTextareaRule) return scrollerNames.includes('textarea');
  return ruleNames.some((name) => name !== 'textarea' && scrollerNames.includes(name));
}

function coveredScrollAreasIn(stylesheets: Stylesheet[], textareaClasses: ReadonlySet<string>, isFrozen: (repoPath: string) => boolean): string[] {
  const styledElements = stylesheets.flatMap(({ repoPath, rules }) => rules.map((rule) => {
    const selectors = splitOutsideParentheses(selectorOf(rule), /,/).map((selector) => ({ selector, names: scrolledNamesOf(selector, textareaClasses) }));
    return { repoPath, rule, selectors, properties: propertiesOf(rule) };
  }));
  const declaredValuesByVariable = new Map<string, string[]>();
  for (const { rule, properties } of styledElements) {
    if (isWhereBarsTakeTheirOwnSpace(rule)) continue;
    for (const { name, value } of properties) {
      if (name.startsWith('--')) declaredValuesByVariable.set(name, [...(declaredValuesByVariable.get(name) ?? []), value]);
    }
  }
  const selectorsThatStopScrolling = new Set(styledElements.filter(({ rule }) => rule.declarations.includes('overflow: visible')).flatMap(({ selectors }) => selectors.map(({ selector }) => selector)));

  const paddingsOn = (names: string[], side: BarSide, scroller: StyleRule) => styledElements.flatMap(({ repoPath, rule, selectors, properties }) => {
    const matchedSelector = rule === scroller ? selectors[0] : selectors.find((entry) => !selectorsThatStopScrolling.has(entry.selector) && appliesTo(entry.names, names));
    if (!matchedSelector) return [];
    return properties.filter(({ name }) => SIDE_PROPERTIES[side].includes(name)).map(({ name, value }) => ({
      where: `${repoPath}: ${matchedSelector.selector} { ${name}: ${value} }`,
      px: Math.min(...valuesWithVariablesFilled(value, declaredValuesByVariable).map((filled) => paddingPxAt(side, name, filled))),
    }));
  });

  return styledElements.filter(({ repoPath }) => !isFrozen(repoPath)).flatMap(({ repoPath, rule, selectors }) => selectors.flatMap(({ selector, names }) => {
    const sides: BarSide[] = names.includes('textarea') ? ['right'] : barSidesOf(rule);
    return sides.flatMap((side) => {
      const fix = `keep at least ${LANE_PX}px of ${side} padding there, or use var(${LANE_VARIABLE}), so a floating scrollbar covers nothing`;
      const paddings = paddingsOn(names, side, rule);
      if (paddings.length === 0) return [`${repoPath}: ${selector} scrolls with no ${side} padding; ${fix}`];
      return paddings.filter(({ px }) => px < LANE_PX).map(({ where }) => `${where} narrows the scroll area ${selector}; ${fix}`);
    });
  }));
}

test('every scroll area keeps its content clear of a floating scrollbar, which no browser reserves space for', () => {
  const frozenPrefixesByFeature = readFrozenPathPrefixesByFeature();
  const stylesheets = trackedFiles(/^public\/.*\.css$/).map((repoPath) => ({ repoPath, rules: styleRulesOf(readTracked(repoPath)) }));
  const covered = coveredScrollAreasIn(stylesheets, textareaClassesInSource(), (repoPath) => frozenFeatureOfPath(repoPath, frozenPrefixesByFeature) !== null);
  assert.deepEqual([...new Set(covered)], []);
});
