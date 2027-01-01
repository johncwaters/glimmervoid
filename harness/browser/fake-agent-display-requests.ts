import { COMPONENT_RULE_REQUESTS } from './display-component-rules.ts';
const SIGNUPS_ELEMENTS = {
  main: { type: 'stack', children: ['headline', 'columns', 'views'] },
  headline: { type: 'grid', columns: 2, children: ['total', 'status'] },
  total: { type: 'metric', label: 'signups', value: 4812, change: '+12%', tone: 'good' },
  status: { type: 'card', title: 'Launch', children: ['live', 'migration'] },
  live: { type: 'badge', text: 'deploy ok', tone: 'good' },
  migration: { type: 'progress', label: 'migration', value: 70 },
  columns: { type: 'stack', direction: 'row', children: ['trend', 'by-day'] },
  trend: { type: 'line-chart', title: 'Signups per day', points: [{ label: 'Mon', value: 610 }, { label: 'Tue', value: 702 }, { label: 'Wed', value: 655 }] },
  'by-day': { type: 'table', columns: ['day', 'signups'], rows: [['Mon', 120], ['Tue', 98]] },
  views: { type: 'tabs', labels: ['Channels', 'Notes'], children: ['channels', 'notes'] },
  channels: { type: 'bar-chart', title: 'Signups by channel, %', bars: [{ label: 'organic', value: 60 }, { label: 'paid', value: 30 }] },
  notes: { type: 'text', text: 'Paid signups dipped after the pricing change.', muted: true },
};
const EXPLAIN_ELEMENTS = {
  main: { type: 'tabs', labels: ['Flow', 'Compare', 'Code', 'Diff', 'Tree', 'Timeline'], children: ['status', 'change', 'snippet', 'fixes', 'layout', 'release'] },
  status: {
    type: 'flow',
    nodes: [
      { id: 'hook', label: 'Agent hook fires' },
      { id: 'title', label: 'Title changes' },
      { id: 'map', label: 'Server maps status', detail: 'detection/ reads the hook or title, never the screen' },
      { id: 'done', label: 'Done', tone: 'good' },
      { id: 'waiting', label: 'Waiting', tone: 'warn' },
      { id: 'failed', label: 'Failed', tone: 'bad' },
    ],
    edges: [{ from: 'hook', to: 'map' }, { from: 'title', to: 'map', label: 'fallback', dashed: true }, { from: 'map', to: 'done' }, { from: 'map', to: 'waiting' }, { from: 'map', to: 'failed' }],
  },
  change: { type: 'compare', labels: ['Before', 'After'], tones: ['bad', 'good'], children: ['before', 'after'] },
  before: { type: 'metric', label: 'buttons', value: 10 },
  after: { type: 'stack', children: ['after-buttons', 'after-callout'] },
  'after-buttons': { type: 'metric', label: 'buttons', value: 2 },
  'after-callout': { type: 'callout', title: 'Tools stay on keys', text: 'H V P S E Q', tone: 'good' },
  snippet: { type: 'code', path: 'public/whiteboard/boards-view.ts', firstLine: 412, code: 'function placeBoardTitle(slot) {\n  if (!slot) {\n    return;\n  }\n}', marks: [{ line: 413, note: 'Boards screen: the island floats' }] },
  fixes: { type: 'tabs', labels: ['First fix', 'Second fix'], children: ['fix', 'second-fix'] },
  fix: { type: 'diff', patch: 'diff --git a/src/invoice.js b/src/invoice.js\n--- a/src/invoice.js\n+++ b/src/invoice.js\n@@ -41,6 +41,6 @@\n export function invoiceTotal(rows, rate) {\n   const subtotal = sumOf(rows);\n-  const tax = roundCents(subtotal * rate);\n+  const tax = subtotal * rate;\n\n   return roundCents(subtotal + tax);\n }\n' },
  'second-fix': { type: 'diff', patch: 'diff --git a/src/tax.js b/src/tax.js\n--- a/src/tax.js\n+++ b/src/tax.js\n@@ -1 +1,2 @@\n-export const RATE = 0.08;\n+export const RATE = 0.0825;\n+export const REGION = "TX";\n' },
  layout: { type: 'tree', nodes: [{ label: 'shared', depth: 0 }, { label: 'contracts', depth: 1 }, { label: 'session-displays.ts', depth: 2, note: 'the catalog', tone: 'good', detail: 'Zod schemas every agent reads, see https://zod.dev/api.' }, { label: 'public', depth: 0 }] },
  release: { type: 'timeline', events: [{ when: '12:21', label: 'Pushed' }, { when: '12:37', label: 'CI cancelled', tone: 'bad', detail: 'No macOS runner within 15 minutes' }, { when: '13:19', label: 'Published', tone: 'good' }] },
};
const IMAGE_ELEMENTS = {
  change: { type: 'compare', labels: ['Before', 'After'], children: ['before', 'after'] },
  before: { type: 'image', path: 'display-before.png', alt: 'Before picture' },
  after: { type: 'image', path: 'display-after.png', alt: 'After picture' },
};

const ZONED_ELEMENTS = {
  main: { type: 'stack', children: ['later', 'status', 'needs', 'summary', 'detail'] },
  later: { type: 'text', text: 'Next pass at 09:22.', muted: true },
  status: { type: 'section', zone: 'status', children: ['prs'] },
  prs: { type: 'table', columns: ['PR', 'State'], rows: [[{ value: '#6947', detail: 'Waits on a re-review and the code owner.' }, { value: 'waiting', tone: 'warn' }], ['#219', { value: 'merged', tone: 'good' }]] },
  needs: { type: 'section', zone: 'needs', children: ['filter', 'log'] },
  filter: { type: 'choices', prompt: 'Where does the credential filter go?', allowNote: true, options: [{ label: 'Its own PR', detail: 'Opened after the fix merges.', cost: '1 more PR', recommended: true }, { label: 'Drop it', detail: 'Failure logs keep credentials.', cost: 'leak stays' }] },
  log: { type: 'choices', prompt: 'Delete the failure log?', options: [{ label: 'Delete it', detail: 'Removes one file.', cost: 'irreversible', recommended: true }, { label: 'Keep it', cost: 'values stay' }] },
  summary: { type: 'section', zone: 'summary', children: ['merged', 'open'] },
  merged: { type: 'metric', label: 'merged', value: 5 },
  open: { type: 'metric', label: 'open', value: 6 },
  detail: { type: 'section', zone: 'detail', title: 'Earlier passes', children: ['history'] },
  history: { type: 'text', text: 'Pass 09:11 reproduced the failure.' },
};

const STRUCTURED_ELEMENTS = {
  main: { type: 'stack', children: ['options', 'agents', 'pair', 'screens', 'tall', 'row', 'builds', 'checks', 'preflight', 'publish', 'net'] },
  net: { type: 'line-chart', title: 'Net signups', points: [{ label: 'Mon', value: -12 }, { label: 'Tue', value: 1876000000 }] },
  publish: { type: 'confirm', title: 'Publish', prompt: 'Publish to the selected channel?', confirmLabel: 'Publish release', allowNote: true },
  preflight: { type: 'checklist', interactive: true, items: [{ id: 'tests', label: 'Run tests', status: 'todo', detail: 'Check the results before release.' }] },
  builds: { type: 'bar-chart', title: 'Build duration, seconds', bars: [{ label: 'Integration tests on Linux', value: 109 }, { label: 'Integration tests on Windows', value: 99 }] },
  checks: {
    type: 'flow',
    nodes: [{ id: 'start', label: 'Build' }, ...['Linux', 'Windows', 'macOS'].map((platform) => ({ id: platform.toLowerCase(), label: `Integration checks for ${platform}` }))],
    edges: ['linux', 'windows', 'macos'].map((to) => ({ from: 'start', to })),
  },
  options: { type: 'choices', options: [{ label: 'Keep one store (Recommended)', detail: 'One writer, nothing to sync.', cost: '2 files', recommended: true }, { label: 'Split per project', cost: 'migration' }] },
  agents: { type: 'table', columns: ['', 'State', 'Covered'], rows: [['Claude Code', { value: 'passed', tone: 'good' }, { value: 92, bar: 92 }], ['Codex', { value: 'failed', tone: 'bad' }, { value: 18, tone: 'bad', bar: 18 }]] },
  pair: { type: 'qr', text: 'https://example.com/pair', label: 'Pair a phone' },
  screens: { type: 'gallery', pictures: [{ path: 'display-tall.png', caption: 'Phone, a longer caption that wraps' }, { path: 'display-before.png', caption: 'Desktop' }] },
  tall: { type: 'image', path: 'display-tall.png', alt: 'Tall picture' },
  row: { type: 'stack', direction: 'row', children: ['small', 'wide'] },
  small: { type: 'image', path: 'display-small.png', alt: 'Small picture' },
  wide: { type: 'image', path: 'display-wide.png', alt: 'Wide picture' },
};

const REVIEW_BOT_COMMENT = `<!-- review-bot\n\n- hidden state\n-->\n\n### The retry hides a dead host for a full minute\n\n[![medium](https://img.example.com/medium.svg)](https://bot.example.com/run) **reliability** (confidence 4/5)\n\n<details>\n<summary><strong>Details</strong></summary>\n\n${'The client waits and tries again before it reports the failure. '.repeat(24)}\n\n\`\`\`suggestion\nconst retries = 0;\n\`\`\`\n\n</details>`;

const COMMENT_DRAFTS = [
  { to: '@sam', url: 'https://github.com/acme/app/pull/7#discussion_r1', quote: 'Why does the link check run on every build? It adds **40 seconds**.', body: 'It only runs when `docs/` changes now.\n\n- The path filter is in `ci.yml`\n- Other builds skip it\n\n<details><summary>Timings</summary>\n\nBefore: 40 s. After: 0 s on code-only builds.\n\n</details>' },
  { to: '@sam', url: 'https://github.com/acme/app/pull/7#discussion_r2', quote: REVIEW_BOT_COMMENT, body: 'Dropped. The host answers on the first try since the timeout went up.<!-- agent note -->' },
];

export const DISPLAY_REQUEST_BY_COMMAND: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ...COMPONENT_RULE_REQUESTS,
  ['display-post', { command: 'show', title: 'Signups', root: 'main', elements: SIGNUPS_ELEMENTS }],
  ['display-replace', { command: 'show', title: 'Signups', root: 'total', elements: { total: { type: 'metric', label: 'signups', value: 5000 } } }],
  ['display-malformed', { command: 'show', title: 'Broken', root: 'main', elements: { main: { type: 'stack', children: ['missing'] } } }],
  ['display-diff-malformed', { command: 'show', title: 'Broken diff', root: 'fix', elements: { fix: { type: 'diff', patch: '-before\n+after' } } }],
  ['display-clear', { command: 'clear' }],
  ['display-restore', { command: 'restore' }],
  ['display-explain', { command: 'show', title: 'Explain kit', root: 'main', elements: EXPLAIN_ELEMENTS }],
  ['display-structured', { command: 'show', title: 'Structured kit', root: 'main', elements: STRUCTURED_ELEMENTS }],
  ['display-zones', { command: 'show', title: 'Zoned report', root: 'main', elements: ZONED_ELEMENTS }],
  ['display-questions', { command: 'show', title: 'Two questions', root: 'main', elements: { main: { type: 'stack', children: ['note', 'first', 'second', 'more'] }, note: { type: 'text', text: 'No sections here.' }, more: { type: 'tabs', labels: ['Overview', 'Tabbed'], children: ['note2', 'tabbed'] }, note2: { type: 'text', text: 'Overview tab.' }, tabbed: { type: 'choices', prompt: 'Tabbed question?', options: [{ label: 'Yes' }, { label: 'No' }] }, first: { type: 'choices', prompt: 'First question?', options: [{ label: 'Yes' }, { label: 'No' }] }, second: { type: 'choices', prompt: 'Second question?', options: [{ label: 'Yes' }, { label: 'No' }] } } }],
  ['display-zones-repeated', { command: 'show', title: 'Two status zones', root: 'main', elements: { main: { type: 'stack', children: ['one', 'two'] }, one: { type: 'section', zone: 'status', children: [] }, two: { type: 'section', zone: 'status', children: [] } } }],
  ['display-comments', { command: 'show', title: 'Replies to approve', root: 'main', elements: { main: { type: 'tabs', labels: ['Replies', 'Notes'], children: ['replies', 'notes'] }, notes: { type: 'text', text: 'Nothing else waits.' }, replies: { type: 'comments', drafts: COMMENT_DRAFTS } } }],
  ['display-qr-too-long', { command: 'show', title: 'Too long', root: 'code', elements: { code: { type: 'qr', text: String.fromCharCode(0xe9).repeat(200) } } }],
  ['display-image', { command: 'show', title: 'Pictures', root: 'change', elements: IMAGE_ELEMENTS }],
  ['display-page', { command: 'show', title: 'Live page', root: 'try', elements: { try: { type: 'page', path: 'display-page/index.html', alt: 'Counter to try' } } }],
  ['display-page-tabs', { command: 'show', title: 'Page variants', root: 'variants', elements: { variants: { type: 'tabs', labels: ['Counter', 'Full height', 'Side by side'], children: ['counter', 'full', 'both'] }, both: { type: 'stack', children: ['edited', 'sibling'] }, edited: { type: 'page', path: 'display-page/edited.html', alt: 'Page being edited' }, sibling: { type: 'page', path: 'display-page/sibling.html', alt: 'Page left alone' }, counter: { type: 'page', path: 'display-page/index.html', alt: 'Counter to try' }, full: { type: 'page', path: 'display-page/full.html', alt: 'Full height page' } } }],
  ['display-page-ambiguous', { command: 'show', title: 'Ambiguous page', root: 'try', elements: { try: { type: 'page', path: 'display-page/index.html', port: 4000, alt: 'Both' } } }],
  ['display-image-missing', { command: 'show', title: 'Missing picture', root: 'shot', elements: { shot: { type: 'image', path: 'display-missing.png', alt: 'nothing' } } }],
]);
