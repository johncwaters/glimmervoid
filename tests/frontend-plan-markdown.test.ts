import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePlanMarkdown, planCodeLanguageClassOf } from '../public/plan/plan-markdown-core.ts';
import type { PlanBlock, PlanInline } from '../public/plan/plan-markdown-core.ts';

function inlineLinksOf(nodes: readonly PlanInline[]): Extract<PlanInline, { type: 'link' }>[] {
  const links: Extract<PlanInline, { type: 'link' }>[] = [];
  for (const node of nodes) {
    if (node.type === 'link') {
      links.push(node);
      links.push(...inlineLinksOf(node.children));
      continue;
    }
    if (node.type === 'emphasis' || node.type === 'strong') links.push(...inlineLinksOf(node.children));
  }
  return links;
}

function inlineTextOf(nodes: readonly PlanInline[]): string {
  return nodes
    .map((node) => (node.type === 'text' || node.type === 'code' || node.type === 'fileRef' ? node.text : inlineTextOf(node.children)))
    .join('');
}

function paragraphLinksOf(blocks: readonly PlanBlock[]): Extract<PlanInline, { type: 'link' }>[] {
  return blocks.flatMap((block) => (block.type === 'paragraph' ? inlineLinksOf(block.children) : []));
}

function paragraphTextOf(blocks: readonly PlanBlock[]): string {
  return blocks
    .flatMap((block) => (block.type === 'paragraph' ? [inlineTextOf(block.children)] : []))
    .join('\n');
}

test('plan rendering keeps safe links, shows file links as name and line, and leaves unsafe URLs and raw HTML as text', () => {
  const markdown = [
    '[web](https://example.com/path) [plain](http://example.org)',
    '[script](javascript:alert(1)) [payload](data:text/html;base64,abc)',
    '<script>alert(1)</script>',
    '[boards-view.ts](file:///wt/public/boards-view.ts#L516-L530) and [app.py](/abs/path/app.py:12) and [main.rs](/repo/src/main.rs:12:5) per the [setup guide](docs/setup.md#install)',
  ].join('\n\n');
  const blocks = parsePlanMarkdown(markdown);
  const links = paragraphLinksOf(blocks);
  assert.deepEqual(links.map((link) => link.href), ['https://example.com/path', 'http://example.org/']);
  const renderedText = paragraphTextOf(blocks);
  assert.match(renderedText, /script payload/);
  assert.match(renderedText, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(renderedText, /javascript:|data:text/);
  assert.match(renderedText, /boards-view\.ts:516-530 and app\.py:12 and main\.rs:12 per the setup guide/);
});

test('a fenced code info string renders at most one safe language class', () => {
  const markdown = [
    '```js dialog-overlay',
    'alert(1)',
    '```',
    '',
    '```plan face" onclick="x',
    'body',
    '```',
    '',
    '```<script>',
    'body',
    '```',
  ].join('\n');
  const blocks = parsePlanMarkdown(markdown);
  const codeBlocks = blocks.filter((block) => block.type === 'code');
  assert.deepEqual(codeBlocks.map((block) => block.language), ['js', 'plan', '']);
  assert.deepEqual(codeBlocks.map((block) => planCodeLanguageClassOf(block.language)), ['language-js', 'language-plan', undefined]);
});

test('GitHub issue text keeps intraword underscores, links bare URLs and shows img tags as a placeholder', () => {
  const [paragraph] = parsePlanMarkdown('?order_by=_created_by see https://github.com/a/b/pull/1. <img src="https://x.test/y.png"><br>');
  assert.deepEqual(paragraph, {
    type: 'paragraph',
    children: [
      { type: 'text', text: '?order_by=_created_by see ' },
      { type: 'link', href: 'https://github.com/a/b/pull/1', children: [{ type: 'text', text: 'https://github.com/a/b/pull/1' }] },
      { type: 'text', text: '. (image)' },
    ],
  });
});

test('agent reply markdown keeps short-delimiter tables and loose ordered lists whole with their start number', () => {
  const blocks = parsePlanMarkdown(['| Option | Change |', '|---|:-:|', '| A | hairline |', '', '3. three', '', '4. four', '', 'after'].join('\n'));
  assert.deepEqual(blocks.map((block) => block.type), ['table', 'list', 'paragraph']);
  const list = blocks[1];
  assert.ok(list?.type === 'list');
  assert.equal(list.start, 3);
  assert.equal(list.items.length, 2);
  const wrapped = parsePlanMarkdown(['1. first item that wraps', '   onto a second line', '2. second', 'Changed:', 'foo.ts'].join('\n'));
  assert.deepEqual(wrapped.map((block) => block.type), ['list', 'paragraph']);
  assert.ok(wrapped[0]?.type === 'list');
  assert.equal(wrapped[0].items.length, 2);
  assert.deepEqual(wrapped[1], { type: 'paragraph', children: [{ type: 'text', text: 'Changed:\nfoo.ts' }] });
});
