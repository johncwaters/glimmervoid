import type { DisplayElement, DisplayRequestElement } from '../../shared/contracts/session-displays.ts';

export const RULE_PAGE_FILE = 'display-rule-page.html';
const COMMAND_PREFIX = 'display-rule-';

export interface Limit { max: number; because: string }

interface ComponentRule {
  elements: Record<string, DisplayRequestElement>;
  root: string;
  row: string | null;
  columns?: readonly string[];
  edges?: Limit;
  actions?: Limit;
}

const LONG_LABEL = 'Integration tests for the linked machine runner on Windows';
const LONG_TEXT = 'The client waits and tries again before it reports the failure, so a dead host stays hidden for a full minute while the session keeps its old status.';
const MIXED_TEXT = { short: { type: 'text', text: 'Short note.' }, long: { type: 'text', text: LONG_TEXT, muted: true } } satisfies Record<string, DisplayRequestElement>;

function single(element: DisplayRequestElement): Pick<ComponentRule, 'elements' | 'root'> {
  return { elements: { sample: element }, root: 'sample' };
}

function withText(root: DisplayRequestElement): Pick<ComponentRule, 'elements' | 'root'> {
  return { elements: { ...MIXED_TEXT, sample: root }, root: 'sample' };
}

const TEXT_CHILDREN = ['short', 'long'];

export const COMPONENT_RULES: Record<DisplayElement['type'], ComponentRule> = {
  stack: { ...withText({ type: 'stack', children: TEXT_CHILDREN }), row: '.display-stack > *' },
  grid: { ...withText({ type: 'grid', columns: 2, children: TEXT_CHILDREN }), row: '.display-grid', columns: ['.display-grid > :nth-child(odd)', '.display-grid > :nth-child(even)'] },
  card: { ...withText({ type: 'card', title: LONG_LABEL, children: TEXT_CHILDREN }), row: '.display-card' },
  section: {
    elements: { ...MIXED_TEXT, sample: { type: 'stack', children: ['status'] }, status: { type: 'section', zone: 'status', title: LONG_LABEL, children: TEXT_CHILDREN } },
    root: 'sample',
    row: '.display-section',
  },
  tabs: { ...withText({ type: 'tabs', labels: ['Short', LONG_LABEL], children: TEXT_CHILDREN }), row: '.display-tab-panel' },
  heading: { ...single({ type: 'heading', text: LONG_LABEL }), row: null },
  text: { ...single({ type: 'text', text: `${LONG_TEXT} See https://example.com/runs/7.` }), row: null },
  metric: { ...single({ type: 'metric', label: 'sessions that came back', value: 1_876_000, change: '+12% against last week', tone: 'good' }), row: '.display-stat' },
  badge: { ...single({ type: 'badge', text: LONG_LABEL, tone: 'warn' }), row: '.display-badge' },
  progress: { ...single({ type: 'progress', label: LONG_LABEL, value: 1834, max: 2600 }), row: '.display-progress' },
  table: {
    ...single({ type: 'table', columns: ['Check', 'State', 'Seconds'], rows: [[{ value: LONG_LABEL, detail: LONG_TEXT }, { value: 'failed', tone: 'bad' }, 1834], ['Unit tests', { value: 'passed', tone: 'good' }, 9]] }),
    row: '.display-table tbody tr', columns: ['.display-table :is(th, td):first-child', '.display-table :is(th, td):nth-child(2)'],
  },
  'bar-chart': { ...single({ type: 'bar-chart', title: 'Build duration, seconds', bars: [{ label: LONG_LABEL, value: 1834 }, { label: 'Unit tests', value: 9 }] }), row: '.display-bar', columns: ['.display-bar-label'] },
  'line-chart': { ...single({ type: 'line-chart', title: 'Net signups per day', points: [{ label: 'Monday', value: -12 }, { label: 'Tuesday', value: 1_876_000_000 }] }), row: '.display-chart', edges: { max: 2, because: 'the list of values sits outside the chart frame' } },
  compare: {
    ...withText({ type: 'compare', labels: ['Before', LONG_LABEL], tones: ['bad', 'good'], children: ['short', 'long'] }),
    row: '.display-compare-side',
  },
  code: {
    ...single({ type: 'code', path: 'public/whiteboard/boards-view.ts', firstLine: 98, code: `function placeBoardTitle(slot) {\n  if (!slot) {\n    return fallbackTitleFor(${Array.from({ length: 12 }, (_, index) => `slot${index}`).join(', ')});\n  }\n}`, marks: [{ line: 99, note: LONG_LABEL }] }),
    row: '.display-code-row', columns: ['.display-code-text'],
  },
  diff: {
    ...single({ type: 'diff', patch: 'diff --git a/src/tax.js b/src/tax.js\n--- a/src/tax.js\n+++ b/src/tax.js\n@@ -1 +1,2 @@\n-export const RATE = 0.08;\n+export const RATE = 0.0825;\n+export const REGION = "TX";\n' }),
    row: '.display-diff-head',
  },
  tree: {
    ...single({ type: 'tree', nodes: [{ label: 'shared', depth: 0 }, { label: 'contracts', depth: 1 }, { label: 'session-displays.ts', depth: 2, note: LONG_LABEL, tone: 'good', detail: LONG_TEXT }, { label: 'public', depth: 0 }] }),
    row: '.display-tree-item', edges: { max: 3, because: 'one per depth' },
  },
  timeline: {
    ...single({ type: 'timeline', events: [{ when: '12:21', label: 'Pushed' }, { when: 'yesterday 12:37', label: LONG_LABEL, tone: 'bad', detail: LONG_TEXT }, { when: '13:19', label: 'Published', tone: 'good' }] }),
    row: '.display-timeline-event', columns: ['.display-timeline-when', '.display-timeline-event :is(.display-timeline-label, .display-detail-text)'],
  },
  flow: {
    ...single({ type: 'flow', nodes: [{ id: 'hook', label: 'Agent hook fires' }, { id: 'map', label: 'Server maps the hook to a status', detail: LONG_TEXT }, { id: 'done', label: 'Done', tone: 'good' }, { id: 'failed', label: 'Failed', tone: 'bad' }], edges: [{ from: 'hook', to: 'map', label: 'over the socket' }, { from: 'map', to: 'done' }, { from: 'map', to: 'failed' }] }),
    row: '.display-flow-node', edges: { max: Infinity, because: 'every box centers its own text' },
  },
  callout: { ...single({ type: 'callout', title: LONG_LABEL, text: LONG_TEXT, tone: 'bad' }), row: '.display-callout' },
  qr: { ...single({ type: 'qr', text: 'https://example.com/pair', label: 'Pair a phone' }), row: '.display-qr' },
  choices: {
    ...single({ type: 'choices', prompt: 'Where does the credential filter go?', context: LONG_TEXT, allowNote: true, options: [{ label: LONG_LABEL, detail: LONG_TEXT, cost: '1 more pull request', recommended: true }, { label: 'Drop it', detail: 'Logs keep credentials.', cost: 'leak stays' }] }),
    row: '.display-choice', edges: { max: 2, because: 'the text of the recommended mark is inset in its outline' },
  },
  kv: { ...single({ type: 'kv', title: 'Release', rows: [{ key: 'Version', value: '0.78.1' }, { key: LONG_LABEL, value: LONG_TEXT.slice(0, 118), copyable: true, tone: 'bad' }] }), row: '.display-kv-row', columns: ['.display-kv-key', '.display-kv-text'] },
  confirm: {
    ...single({ type: 'confirm', title: 'Publish the release', prompt: LONG_TEXT, consequences: ['Every install updates within a day.', LONG_TEXT], tone: 'warn', confirmLabel: 'Publish release', cancelLabel: 'Keep the draft', allowNote: true }),
    row: '.display-confirm', columns: ['.display-confirm > :not(.display-confirm-controls)'], actions: { max: 2, because: 'confirm and its way out' },
  },
  checklist: {
    ...single({ type: 'checklist', title: 'Before the release', interactive: true, items: [{ id: 'tests', label: LONG_LABEL, status: 'todo', detail: LONG_TEXT }, { id: 'notes', label: 'Write the notes', status: 'done' }, { id: 'push', label: 'Push the tag', status: 'blocked', detail: 'Waits for the tests.' }] }),
    row: '.display-checklist-item',
  },
  form: {
    ...single({ type: 'form', title: 'Release settings', description: LONG_TEXT, submitLabel: 'Use these settings', fields: [{ name: 'version', label: 'Version', kind: 'text', defaultValue: '0.79.0' }, { name: 'wait', label: LONG_LABEL, kind: 'number', defaultValue: 15 }, { name: 'notify', label: 'Tell the channel', kind: 'toggle', defaultValue: true }, { name: 'channel', label: 'Channel', kind: 'select', options: ['stable', 'next'], defaultValue: 'next' }] }),
    row: '.display-form-field, .display-form-toggle-row',
  },
  comments: {
    ...single({ type: 'comments', drafts: [
      { to: '@sam', url: 'https://github.com/acme/app/pull/7#discussion_r1', quote: 'Why does the link check run on every build? It adds **40 seconds**.', body: LONG_TEXT },
      { to: '@review-bot', url: 'https://github.com/acme/app/pull/7#discussion_r2', quote: `### The retry hides a dead host\n\n${`${LONG_TEXT} `.repeat(6)}\n\n<details><summary>Suggested fix</summary>\n\nDrop the retry.\n\n</details>`, body: 'Dropped. The host answers on the first try now.' },
      { body: 'A new comment that answers nobody.' },
    ] }),
    row: '.display-comment', edges: { max: 2, because: 'text folded inside a quoted comment follows its arrow' }, actions: { max: 3, because: 'the title opens the thread, the text opens the editor and a long quote unfolds, none of them drawn as a button' },
  },
  image: { ...single({ type: 'image', path: 'display-before.png', alt: LONG_LABEL }), row: '.display-image' },
  gallery: { ...single({ type: 'gallery', pictures: [{ path: 'display-tall.png', caption: LONG_LABEL }, { path: 'display-before.png', caption: 'Desktop' }] }), row: '.display-gallery-item', columns: ['.display-gallery-item:nth-child(odd)', '.display-gallery-item:nth-child(even)'] },
  page: { ...single({ type: 'page', path: RULE_PAGE_FILE, alt: 'Counter to try', height: 120 }), row: '.display-page' },
};

export function commandFor(type: string): string {
  return `${COMMAND_PREFIX}${type}`;
}

export const COMPONENT_RULE_REQUESTS: readonly (readonly [string, unknown])[] = Object.entries(COMPONENT_RULES)
  .map(([type, rule]) => [commandFor(type), { command: 'show', title: type, root: rule.root, elements: rule.elements }]);
