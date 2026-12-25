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

const STRUCTURED_ELEMENTS = {
  main: { type: 'stack', children: ['options', 'agents', 'pair', 'screens', 'tall', 'row'] },
  options: { type: 'choices', options: [{ label: 'Keep one store', detail: 'One writer, nothing to sync.', cost: '2 files', recommended: true }, { label: 'Split per project', cost: 'migration' }] },
  agents: { type: 'table', columns: ['', 'State', 'Covered'], rows: [['Claude Code', { value: 'passed', tone: 'good' }, { value: 92, bar: 92 }], ['Codex', { value: 'failed', tone: 'bad' }, { value: 18, tone: 'bad', bar: 18 }]] },
  pair: { type: 'qr', text: 'https://example.com/pair', label: 'Pair a phone' },
  screens: { type: 'gallery', pictures: [{ path: 'display-tall.png', caption: 'Phone, a longer caption that wraps' }, { path: 'display-before.png', caption: 'Desktop' }] },
  tall: { type: 'image', path: 'display-tall.png', alt: 'Tall picture' },
  row: { type: 'stack', direction: 'row', children: ['small', 'wide'] },
  small: { type: 'image', path: 'display-small.png', alt: 'Small picture' },
  wide: { type: 'image', path: 'display-wide.png', alt: 'Wide picture' },
};

export const DISPLAY_REQUEST_BY_COMMAND: ReadonlyMap<string, unknown> = new Map([
  ['display-post', { command: 'show', title: 'Signups', root: 'main', elements: SIGNUPS_ELEMENTS }],
  ['display-replace', { command: 'show', title: 'Signups', root: 'total', elements: { total: { type: 'metric', label: 'signups', value: 5000 } } }],
  ['display-malformed', { command: 'show', title: 'Broken', root: 'main', elements: { main: { type: 'stack', children: ['missing'] } } }],
  ['display-diff-malformed', { command: 'show', title: 'Broken diff', root: 'fix', elements: { fix: { type: 'diff', patch: '-before\n+after' } } }],
  ['display-clear', { command: 'clear' }],
  ['display-restore', { command: 'restore' }],
  ['display-explain', { command: 'show', title: 'Explain kit', root: 'main', elements: EXPLAIN_ELEMENTS }],
  ['display-structured', { command: 'show', title: 'Structured kit', root: 'main', elements: STRUCTURED_ELEMENTS }],
  ['display-qr-too-long', { command: 'show', title: 'Too long', root: 'code', elements: { code: { type: 'qr', text: String.fromCharCode(0xe9).repeat(200) } } }],
  ['display-image', { command: 'show', title: 'Pictures', root: 'change', elements: IMAGE_ELEMENTS }],
  ['display-page', { command: 'show', title: 'Live page', root: 'try', elements: { try: { type: 'page', path: 'display-page/index.html', alt: 'Counter to try' } } }],
  ['display-page-tabs', { command: 'show', title: 'Page variants', root: 'variants', elements: { variants: { type: 'tabs', labels: ['Counter', 'Full height', 'Side by side'], children: ['counter', 'full', 'both'] }, both: { type: 'stack', children: ['edited', 'sibling'] }, edited: { type: 'page', path: 'display-page/edited.html', alt: 'Page being edited' }, sibling: { type: 'page', path: 'display-page/sibling.html', alt: 'Page left alone' }, counter: { type: 'page', path: 'display-page/index.html', alt: 'Counter to try' }, full: { type: 'page', path: 'display-page/full.html', alt: 'Full height page' } } }],
  ['display-page-ambiguous', { command: 'show', title: 'Ambiguous page', root: 'try', elements: { try: { type: 'page', path: 'display-page/index.html', port: 4000, alt: 'Both' } } }],
  ['display-image-missing', { command: 'show', title: 'Missing picture', root: 'shot', elements: { shot: { type: 'image', path: 'display-missing.png', alt: 'nothing' } } }],
]);
