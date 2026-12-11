import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { BRANCH_PROMPT_PREFIX } from '../../shared/board-branch-core.ts';
import { BOARD_ASK_QUESTION, DIRECTOR_MISFIT_TEXT, DIRECTOR_DIGEST_TEXT, STUDIO_PROGRESS_ANSWER, LONG_CHECKOUT_REPLY, SHOWN_PAGE_FILE_NAME, SHOWN_PAGE_HTML, SHOWN_PAGE_REPLY, SHOW_CARD_BELOW_COMMAND, SHOWN_CARD_SVG } from './cases-core.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BURST_CAP, DECEPTIVE_LINK_ROW_NUMBER, DECEPTIVE_LINK_TEXT, DECEPTIVE_LINK_URL, LINK_ROW_LINK_TEXT, LINK_ROW_NUMBER, LINK_ROW_PLAIN_TEXT, LINK_ROW_URL, MOTION_REPORT_PREFIX, paintFull, repaintInPlace, WIDE_ROW_LEAD, WIDE_ROW_NUMBER, WIDE_ROW_TARGET } from './frame-core.ts';
import { FAKE_PR_NUMBER, FAKE_PR_URL } from './fake-pr.ts';

const ESC = String.fromCharCode(0x1b);
const DIRECTOR_LANE_PROMPT = 'Read director-prompt.txt and follow its instructions';
const BEL = String.fromCharCode(0x07);
const WORKING_GLYPH = String.fromCharCode(0x280b);
const IDLE_GLYPH = String.fromCharCode(0x2733);
const RESUMED_SESSION_ID = process.argv[process.argv.indexOf('--resume') + 1];
const SESSION_ID = process.argv.includes('--resume') && RESUMED_SESSION_ID ? RESUMED_SESSION_ID : randomUUID();
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_BURST_LINES = 100;
const WRITE_CHUNK_CAP_CHARS = 64 * 1024;
const ANY_MOTION_SGR_TRACKING = `${ESC}[?1003h${ESC}[?1006h`;
const SGR_MOUSE_REPORT = /\x1b\[<(\d+);\d+;\d+([Mm])/g;
const BRACKETED_PASTE_SPLIT = /(\x1b\[20[01]~)/;
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const PARTIAL_PASTE_MARKER_AT_END = /\x1b(?:\[(?:2(?:0[01]?)?)?)?$/;
const CLEAR_LINE_KEYS = /[^\r\n]*\x15|\x05/g;
const KEY_SEQUENCE = /\x1b(?:\[[0-9;?]*[A-Za-z~]|O[A-Za-z]|[^\x00-\x1f[\]O])/g;
const PASTED_LINE_MARK = '\ue000';
const OUT_OF_BAND_COMMAND = /\x1b\]7777;([^\x07]*)\x07/g;
const MODE_SEQUENCE_BY_COMMAND = new Map([
  ['mouse-on', `${ESC}[?1000h${ESC}[?1006h`],
  ['mouse-off', `${ESC}[?1000l${ESC}[?1006l`],
  ['focus-on', `${ESC}[?1004h`],
  ['focus-off', `${ESC}[?1004l`],
  ['da', `${ESC}[c`],
]);
const MOTION_BUTTON_FLAG = 32;
const WHEEL_BUTTON_FLAG = 64;

interface HookEndpoint {
  base: string;
  query: string;
}

const CLAUDE_MODEL_PROBE_FIXTURE = new URL('../../tests/fixtures/agent-models/claude-initialize.jsonl', import.meta.url);

if (process.argv[2] === 'auth' && process.argv[3] === 'status') process.exit(0);

if (process.argv.includes('--input-format')) {
  process.stdout.write(fs.readFileSync(CLAUDE_MODEL_PROBE_FIXTURE, 'utf8'));
  process.exit(0);
}

function triageVerdictOf(payloadText: string): { asks: Record<string, string | null>[] } {
  const [questionsItem, answersItem] = (JSON.parse(payloadText) as { items: { text: string }[] }).items;
  const questions = JSON.parse(questionsItem?.text ?? '[]') as { id: string; question: string }[];
  const earlierAnswers = JSON.parse(answersItem?.text ?? '[]') as { question: string; answer: string }[];
  return { asks: questions.map((asked) => {
    const earlier = earlierAnswers.findLast((answered) => answered.question === asked.question) ?? null;
    return { id: asked.id, answer: earlier?.answer ?? null, source: earlier === null ? null : `earlier answer: ${earlier.question}`, question: null, meanwhile: null };
  }) };
}

if (process.argv.includes('-p') && process.argv.at(-1) === DIRECTOR_LANE_PROMPT) {
  const directorPrompt = fs.readFileSync(path.join(process.cwd(), 'director-prompt.txt'), 'utf8');
  const resultPath = /^Write (.+) with the Write tool/m.exec(directorPrompt)?.[1] ?? '';
  const payloadText = fs.readFileSync(path.join(process.cwd(), 'untrusted.json'), 'utf8');
  const isLongReply = payloadText.includes(LONG_CHECKOUT_REPLY.slice(0, 40));
  const isUnimportantReply = payloadText.includes('The charge goes through src/payments/card.js');
  const isRelayedBranchNews = payloadText.includes('its own line already reached you');
  const replyLine = /"text":\s*"([^"]{1,160})/.exec(payloadText)?.[1]?.trim() ?? null;
  const verdictOf = () => {
    if (payloadText.includes('"studio-questions"')) return triageVerdictOf(payloadText);
    if (payloadText.includes('"studio-progress"')) return /how is it going/i.test(payloadText) ? { isProgress: true, answer: STUDIO_PROGRESS_ANSWER } : { isProgress: false, answer: null };
    if (isLongReply) return { chatLine: DIRECTOR_DIGEST_TEXT, digest: DIRECTOR_DIGEST_TEXT, points: ['Tax rounds to cents'] };
    if (isUnimportantReply || isRelayedBranchNews) return { chatLine: null, digest: null, points: [] };
    return { chatLine: replyLine, digest: null, points: [] };
  };
  const isOffTask = payloadText.includes('Committed refunds');
  const fitVerdict = directorPrompt.includes('"fitsTask"') ? { fitsTask: !isOffTask, misfit: isOffTask ? DIRECTOR_MISFIT_TEXT : null } : {};
  fs.writeFileSync(resultPath, JSON.stringify({ ...verdictOf(), ...fitVerdict }));
  process.exit(0);
}

const screen = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS, tick: 0 };
let motionReportsSinceLinkPaint = 0;

function settingsPathFromArgv(argv: string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg.startsWith('--settings=')) return arg.slice('--settings='.length);
    if (arg === '--settings') return argv[index + 1] ?? null;
  }
  return null;
}

function firstHttpHookUrl(settings: unknown): string | null {
  if (!settings || typeof settings !== 'object') return null;
  const hooks = (settings as { hooks?: unknown }).hooks;
  if (!hooks || typeof hooks !== 'object') return null;
  for (const entries of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const inner = (entry as { hooks?: unknown })?.hooks;
      if (!Array.isArray(inner)) continue;
      for (const hook of inner) {
        const candidate = hook as { type?: unknown; url?: unknown };
        if (candidate?.type !== 'http') continue;
        if (typeof candidate.url !== 'string' || candidate.url.length === 0) continue;
        return candidate.url;
      }
    }
  }
  return null;
}

function endpointFromUrl(rawUrl: string): HookEndpoint | null {
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  const hookIndex = segments.indexOf('hook');
  if (hookIndex < 0) return null;
  const glimmervoidId = segments[hookIndex + 1];
  if (!glimmervoidId) return null;
  return { base: `${parsed.origin}/hook/${glimmervoidId}`, query: parsed.search };
}

function readEndpoint(settingsPath: string | null): HookEndpoint | null {
  if (!settingsPath) return null;
  try {
    const url = firstHttpHookUrl(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
    if (!url) return null;
    return endpointFromUrl(url);
  } catch {
    return null;
  }
}

const endpoint = readEndpoint(settingsPathFromArgv(process.argv.slice(2)));

const BOARD_ANSWER_PREFIX = 'Answer to your board question';
const BRANCH_FOLLOW_UP = 'branch-follow-up';
const BRANCH_DRAFT_REQUEST = 'Draft refunds';
const GIT_IDENTITY_ARGS = ['-c', 'user.name=Fake Agent', '-c', 'user.email=fake-agent@localhost', '-c', 'commit.gpgsign=false'];

function commitRefunds(): void {
  fs.mkdirSync(path.join('src', 'payments'), { recursive: true });
  fs.writeFileSync(path.join('src', 'payments', 'refund-policy.js'), "export function refund(charge) {\n  return { ...charge, refunded: true };\n}\n");
  execFileSync('git', ['add', 'src/payments/refund-policy.js'], { stdio: 'ignore' });
  execFileSync('git', [...GIT_IDENTITY_ARGS, 'commit', '--no-verify', '-m', 'Add refunds beside the card module'], { stdio: 'ignore' });
}

function answerPrompt(command: string, replyText: string): void {
  postHook('userpromptsubmit', { hook_event_name: 'UserPromptSubmit', prompt: command });
  appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
  appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } });
}

function prToolCallOf(command: 'open-pr' | 'mark-pr-ready'): Record<string, unknown> {
  if (command === 'mark-pr-ready') return { tool_input: { command: `gh pr ready ${FAKE_PR_NUMBER}` }, tool_response: { stdout: '' } };
  return { tool_input: { command: 'gh pr create --draft --fill' }, tool_response: { stdout: FAKE_PR_URL, gitOperation: { pr: { action: 'created', url: FAKE_PR_URL } } } };
}

let postedHooksInOrder: Promise<unknown> = Promise.resolve();

function postHook(event: string, payload: Record<string, unknown>): void {
  const hookEndpoint = endpoint;
  if (!hookEndpoint) return;
  postedHooksInOrder = postedHooksInOrder.then(() => fetch(`${hookEndpoint.base}/${event}${hookEndpoint.query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: SESSION_ID, cwd: process.cwd(), ...payload }),
  }).catch(() => {}));
}

const transcriptPath = process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'fake-agent', `${SESSION_ID}.jsonl`) : null;

function appendTranscriptLine(entry: Record<string, unknown>): void {
  if (!transcriptPath) return;
  fs.appendFileSync(transcriptPath, `${JSON.stringify({ uuid: randomUUID(), parentUuid: null, isSidechain: false, sessionId: SESSION_ID, timestamp: new Date().toISOString(), ...entry })}\n`);
}

function callGlimmervoidTool(): void {
  const toolUseId = `toolu_${randomUUID().replaceAll('-', '')}`;
  appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'mcp__glimmervoid__whiteboard', input: { action: 'list' } }] } });
  appendTranscriptLine({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] } });
}

function replyThenRun(replyText: string, command: string): void {
  const toolUseId = `toolu_${randomUUID().replaceAll('-', '')}`;
  appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: replyText }, { type: 'tool_use', id: toolUseId, name: 'Bash', input: { command } }] } });
  appendTranscriptLine({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] } });
}

function editThenReply(filePath: string, replyText: string): void {
  const toolUseId = `toolu_${randomUUID().replaceAll('-', '')}`;
  appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Edit', input: { file_path: filePath, old_string: 'a', new_string: 'b' } }] } });
  appendTranscriptLine({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] } });
  appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } });
}

function setTitle(glyph: string, label: string): void {
  process.stdout.write(`${ESC}]0;${glyph} ${label}${BEL}`);
}

function readSize(): void {
  screen.cols = process.stdout.columns || DEFAULT_COLS;
  screen.rows = process.stdout.rows || DEFAULT_ROWS;
}

function paint(): void {
  process.stdout.write(paintFull(screen.cols, screen.rows, screen.tick));
}

function burstCount(argument: string): number {
  const requested = Number.parseInt(argument, 10);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_BURST_LINES;
  return Math.min(requested, BURST_CAP);
}

function writeBurst(count: number): void {
  let chunk = '';
  for (let line = 0; line < count; line += 1) {
    chunk += `burst ${line}\r\n`;
    if (chunk.length < WRITE_CHUNK_CAP_CHARS) continue;
    process.stdout.write(chunk);
    chunk = '';
  }
  if (chunk.length > 0) process.stdout.write(chunk);
}

function writeRow(rowNumber: number, text: string): void {
  process.stdout.write(`${ESC}[${rowNumber};1H${ESC}[2K${text}`);
}

function osc8Link(url: string, text: string): string {
  return `${ESC}]8;;${url}${BEL}${text}${ESC}]8;;${BEL}`;
}

let isNarrating = false;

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
  main: { type: 'tabs', labels: ['Flow', 'Compare', 'Code', 'Tree', 'Timeline'], children: ['status', 'change', 'snippet', 'layout', 'release'] },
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
  layout: { type: 'tree', nodes: [{ label: 'shared', depth: 0 }, { label: 'contracts', depth: 1 }, { label: 'session-displays.ts', depth: 2, note: 'the catalog', tone: 'good', detail: 'Zod schemas every agent reads' }, { label: 'public', depth: 0 }] },
  release: { type: 'timeline', events: [{ when: '12:21', label: 'Pushed' }, { when: '12:37', label: 'CI cancelled', tone: 'bad', detail: 'No macOS runner within 15 minutes' }, { when: '13:19', label: 'Published', tone: 'good' }] },
};
const IMAGE_ELEMENTS = {
  change: { type: 'compare', labels: ['Before', 'After'], children: ['before', 'after'] },
  before: { type: 'image', path: 'display-before.png', alt: 'Before picture' },
  after: { type: 'image', path: 'display-after.png', alt: 'After picture' },
};
const DISPLAY_REQUEST_BY_COMMAND: ReadonlyMap<string, unknown> = new Map([
  ['display-post', { command: 'show', title: 'Signups', root: 'main', elements: SIGNUPS_ELEMENTS }],
  ['display-replace', { command: 'show', title: 'Signups', root: 'total', elements: { total: { type: 'metric', label: 'signups', value: 5000 } } }],
  ['display-malformed', { command: 'show', title: 'Broken', root: 'main', elements: { main: { type: 'stack', children: ['missing'] } } }],
  ['display-clear', { command: 'clear' }],
  ['display-explain', { command: 'show', title: 'Explain kit', root: 'main', elements: EXPLAIN_ELEMENTS }],
  ['display-image', { command: 'show', title: 'Pictures', root: 'change', elements: IMAGE_ELEMENTS }],
  ['display-image-missing', { command: 'show', title: 'Missing picture', root: 'shot', elements: { shot: { type: 'image', path: 'display-missing.png', alt: 'nothing' } } }],
]);

function postAgentVerb(verb: string, body: unknown): Promise<void> {
  const agentUrl = new URL(process.env.GLIMMERVOID_AGENT_URL ?? '');
  const agentToken = agentUrl.searchParams.get('t') ?? '';
  agentUrl.search = '';
  agentUrl.pathname = `${agentUrl.pathname}/${verb}`;
  return fetch(agentUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${agentToken}` },
    body: JSON.stringify(body),
  }).then(async (reply) => { process.stdout.write(`${verb} ${reply.status} ${await reply.text()}\r\n`); }).catch((error: unknown) => { process.stdout.write(`${verb} failed ${String(error)}\r\n`); });
}

function dispatch(command: string, isPasted = false): void {
  const modeSequence = MODE_SEQUENCE_BY_COMMAND.get(command);
  if (modeSequence) {
    process.stdout.write(modeSequence);
    return;
  }
  if (command === 'link-row') {
    process.stdout.write(ANY_MOTION_SGR_TRACKING);
    writeRow(LINK_ROW_NUMBER, LINK_ROW_PLAIN_TEXT);
    return;
  }
  if (command === 'link-paint') {
    motionReportsSinceLinkPaint = 0;
    writeRow(LINK_ROW_NUMBER, osc8Link(LINK_ROW_URL, LINK_ROW_LINK_TEXT));
    writeRow(DECEPTIVE_LINK_ROW_NUMBER, osc8Link(DECEPTIVE_LINK_URL, DECEPTIVE_LINK_TEXT));
    return;
  }
  if (command === 'link-motion') {
    writeRow(LINK_ROW_NUMBER + 2, `${MOTION_REPORT_PREFIX} ${motionReportsSinceLinkPaint}`);
    return;
  }
  if (command === 'wide-row') {
    writeRow(WIDE_ROW_NUMBER, `${WIDE_ROW_LEAD} ${WIDE_ROW_TARGET}`);
    return;
  }
  if (command === 'history' || command === 'mouse-history') {
    writeBurst(200);
    if (command === 'mouse-history') process.stdout.write(`${ESC}[?1000h${ESC}[?1006h`);
    return;
  }
  if (command === 'frame') {
    screen.tick += 1;
    process.stdout.write(repaintInPlace(screen.cols, screen.rows, screen.tick));
    return;
  }
  if (command === 'burst' || command.startsWith('burst ')) {
    writeBurst(burstCount(command.slice('burst'.length).trim()));
    screen.tick += 1;
    paint();
    return;
  }
  if (command === 'fullscreen') {
    process.stdout.write(`${ESC}[?1049h${ESC}[2J${ESC}[Hfullscreen app`);
    return;
  }
  if (command === 'leave-fullscreen') {
    process.stdout.write(`${ESC}[?1049l`);
    return;
  }
  if (command === 'ask') {
    postHook('permissionrequest', { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    return;
  }
  if (command === 'propose-plan') {
    postHook('permissionrequest-plangate', { hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: '# Export as CSV\n\n- Add the writer\n- Add the button' } });
    return;
  }
  if (command === 'work') {
    postHook('userpromptsubmit', { hook_event_name: 'UserPromptSubmit', prompt: command });
    setTitle(WORKING_GLYPH, 'working');
    return;
  }
  if (command === 'stop') {
    if (isNarrating) appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All green.' }] } });
    isNarrating = false;
    postHook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
    setTitle(IDLE_GLYPH, 'idle');
    return;
  }
  if (command === 'work-glimmervoid') {
    dispatch('work');
    setTimeout(callGlimmervoidTool, 500);
    return;
  }
  if (command === 'narrate') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    for (const testRun of [1, 2, 3]) replyThenRun('Running.', `npm test -- run-${testRun}`);
    replyThenRun('Build passed. The rail now shows the agent logo and the meters color by level, so next I check the board.', 'npm run build');
    replyThenRun('Checking the board.', 'npm run board');
    isNarrating = true;
    return;
  }
  if (command === 'delegate') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: 'Task', input: { subagent_type: 'Explore', description: 'Find the tax table' } }] } });
    isNarrating = true;
    return;
  }
  if (command === 'edit-shop') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    editThenReply('src/checkout/checkout.js', 'The charge goes through src/payments/card.js, so I left it alone.');
    dispatch('stop');
    return;
  }
  if (command === 'long-shop') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    editThenReply('src/checkout/checkout.js', LONG_CHECKOUT_REPLY);
    dispatch('stop');
    return;
  }
  if (command === 'Where does tax get added?') {
    answerPrompt(command, 'Tax is added in src/checkout/checkout.js.');
    dispatch('stop');
    return;
  }
  if (command.startsWith(BOARD_ANSWER_PREFIX)) {
    answerPrompt(command, 'Noted.');
    dispatch('stop');
    return;
  }
  if (command.startsWith(BRANCH_PROMPT_PREFIX) && command.endsWith(BRANCH_DRAFT_REQUEST)) {
    setTitle(WORKING_GLYPH, 'working');
    fs.mkdirSync(path.join('src', 'payments'), { recursive: true });
    fs.writeFileSync(path.join('src', 'payments', 'refund-draft.js'), 'export const draft = true;\n');
    answerPrompt(command, 'Drafted refunds, not committed yet.');
    dispatch('stop');
    return;
  }
  if (command.startsWith(BRANCH_PROMPT_PREFIX)) {
    setTitle(WORKING_GLYPH, 'working');
    commitRefunds();
    answerPrompt(command, 'Committed refunds in src/payments/refund-policy.js.');
    dispatch('stop');
    return;
  }
  if (command === BRANCH_FOLLOW_UP) {
    answerPrompt(command, 'Refunds reuse the charge from src/payments/card.js.');
    dispatch('stop');
    return;
  }
  if (command === 'ask-shop') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postAgentVerb('whiteboard', { sub: 'ask', about: 'src/payments/card.js', question: BOARD_ASK_QUESTION, options: ['Yes, reuse it', 'No, keep them apart'] });
    dispatch('stop');
    return;
  }
  if (command === 'doc-surface') {
    fs.writeFileSync(path.join(process.cwd(), 'display-notes.md'), '# Release notes\n\nFirst draft.\n');
    postAgentVerb('edit', { path: 'display-notes.md' });
    return;
  }
  const displayRequest = DISPLAY_REQUEST_BY_COMMAND.get(command);
  if (displayRequest) {
    postAgentVerb('display', displayRequest);
    return;
  }
  if (command === 'show-page') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    const pagePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shown-page-')), SHOWN_PAGE_FILE_NAME);
    fs.writeFileSync(pagePath, SHOWN_PAGE_HTML);
    postAgentVerb('whiteboard', { sub: 'show', path: pagePath });
    appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SHOWN_PAGE_REPLY }] } });
    dispatch('stop');
    return;
  }
  if (command.startsWith(SHOW_CARD_BELOW_COMMAND)) {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    const cardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shown-card-')), 'refund-flow.svg');
    fs.writeFileSync(cardPath, SHOWN_CARD_SVG);
    postAgentVerb('whiteboard', { sub: 'show', path: cardPath, near: { of: command.slice(SHOW_CARD_BELOW_COMMAND.length).trim(), side: 'bottom' } });
    dispatch('stop');
    return;
  }
  if (command === 'open-pr' || command === 'mark-pr-ready') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postHook('posttooluse', { hook_event_name: 'PostToolUse', tool_name: 'Bash', ...prToolCallOf(command) });
    dispatch('stop');
    return;
  }
  if (command === 'exit') process.exit(0);
  if (!isPasted) return;
  postHook('userpromptsubmit', { hook_event_name: 'UserPromptSubmit', prompt: command });
  setTitle(WORKING_GLYPH, 'working');
}

let pending = '';
let isInBracketedPaste = false;
let partialPasteMarker = '';

function pasteAsOneLine(chunk: string): string {
  const joined = partialPasteMarker + chunk;
  partialPasteMarker = PARTIAL_PASTE_MARKER_AT_END.exec(joined)?.[0] ?? '';
  const complete = joined.slice(0, joined.length - partialPasteMarker.length);
  return complete.split(BRACKETED_PASTE_SPLIT).map((part) => {
    if (part === BRACKETED_PASTE_START) isInBracketedPaste = true;
    if (part === BRACKETED_PASTE_END) isInBracketedPaste = false;
    if (part === BRACKETED_PASTE_START) return PASTED_LINE_MARK;
    if (part === BRACKETED_PASTE_END) return '';
    return isInBracketedPaste ? part.replace(/[\r\n]+/g, ' ') : part.replace(KEY_SEQUENCE, '');
  }).join('');
}

function onInput(chunk: string): void {
  if (chunk === ESC) {
    dispatch('stop');
    return;
  }
  pending += pasteAsOneLine(chunk).replace(OUT_OF_BAND_COMMAND, (_sequence, command: string) => {
    dispatch(command);
    return '';
  });
  pending = pending.replace(CLEAR_LINE_KEYS, '');
  pending = pending.replace(SGR_MOUSE_REPORT, (_report, buttonCode: string, pressOrRelease: string) => {
    const button = Number(buttonCode);
    if (button === WHEEL_BUTTON_FLAG || button === WHEEL_BUTTON_FLAG + 1) {
      if (pressOrRelease === 'M') process.stdout.write('mouse-scroll\r\n');
      return '';
    }
    if (button & MOTION_BUTTON_FLAG) motionReportsSinceLinkPaint += 1;
    return '';
  });
  const lines = pending.split(/[\r\n]/);
  pending = lines.pop() ?? '';
  for (const line of lines) {
    const command = line.replaceAll(PASTED_LINE_MARK, '').trim();
    if (command.length === 0) continue;
    dispatch(command, line.includes(PASTED_LINE_MARK));
  }
}

if (transcriptPath) fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
postHook('sessionstart', { hook_event_name: 'SessionStart', source: 'startup', ...(transcriptPath ? { transcript_path: transcriptPath } : {}) });
setTitle(WORKING_GLYPH, 'working');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
process.stdin.on('data', (chunk: string | Buffer) => { onInput(String(chunk)); });
process.stdin.on('end', () => { process.exit(0); });
process.stdout.on('resize', () => {
  readSize();
  paint();
});
readSize();
paint();
