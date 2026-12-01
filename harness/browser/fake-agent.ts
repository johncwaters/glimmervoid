import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { BRANCH_PROMPT_PREFIX } from '../../shared/board-branch-core.ts';
import { BOARD_ASK_QUESTION, DIRECTOR_MISFIT_TEXT, RESUMED_AFTER_QUESTION_TEXT, STACKED_ANSWERS_PREFIX, PLAN_REPLY_PREFIX, PROPOSED_PLAN_HEADING, ELICITATION_REPLY_PREFIX, ELICITATION_SERVER_NAME, ELICITATION_LINK_URL, AGENT_DONE_LINE, AWAY_REPLY_TEXT, DIRECTOR_DIGEST_TEXT, STUDIO_PROGRESS_ANSWER, DONE_CHILD_LINES, DONE_CHILD_NAME, LONG_CHECKOUT_REPLY, SHOWN_PAGE_FILE_NAME, SHOWN_PAGE_HTML, SHOWN_PAGE_REPLY, SHOW_CARD_BELOW_COMMAND, SHOWN_CARD_SVG } from './cases-core.ts';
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
const LOGIN_MENU_ROW_NUMBER = 4;
const LOGIN_MENU_TEXT = 'Select login method';
const LOGIN_SUCCESS_DELAY_MS = 1500;
const USAGE_LIMIT_DELAY_MS = 500;
const USAGE_LIMIT_RESET_IN_SECONDS = 9 * 3600 + 12 * 60;
const SOON_USAGE_LIMIT_RESET_IN_SECONDS = 60;
const LIMIT_RESET_WAKE_TEXT = 'the operator chose Continue at reset';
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

if (process.argv.includes('--input-format')) {
  process.stdout.write(fs.readFileSync(CLAUDE_MODEL_PROBE_FIXTURE, 'utf8'));
  process.exit(0);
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

const FORM_ELICITATION = {
  hook_event_name: 'Elicitation',
  mcp_server_name: ELICITATION_SERVER_NAME,
  message: 'Details for the new issue',
  mode: 'form',
  requested_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', title: 'Title' },
      priority: { type: 'string', title: 'Priority', enum: ['Urgent', 'High', 'Low'] },
      estimate: { type: 'integer', title: 'Estimate' },
      isBlocking: { type: 'boolean', title: 'Blocking' },
    },
    required: ['title', 'priority'],
  },
};

const LINK_ELICITATION = { hook_event_name: 'Elicitation', mcp_server_name: ELICITATION_SERVER_NAME, message: 'Sign in to continue', mode: 'url', url: ELICITATION_LINK_URL };

const PLAN_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'ExitPlanMode',
  tool_input: { plan: `## ${PROPOSED_PLAN_HEADING}\n\n1. Move paint into board-paint.worker.ts\n2. Transfer the canvas on open\n3. Measure frame time before and after` },
};

const STACKED_QUESTION_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      { question: 'Which store?', header: 'Storage', multiSelect: false, options: [{ label: 'SQLite (Recommended)', description: 'One file' }, { label: 'Postgres', description: 'A server' }] },
      { question: 'Which cache?', header: 'Cache', multiSelect: false, options: [{ label: 'None (Recommended)', description: 'Read through' }, { label: 'Memory', description: 'Per process' }] },
    ],
  },
};

const MULTI_SELECT_QUESTION_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [{ question: 'Which stores?', header: 'Storage', multiSelect: true, options: [{ label: 'SQLite (Recommended)', description: 'One file' }, { label: 'Postgres', description: 'A server' }, { label: 'Redis', description: 'A cache' }] }],
  },
};

const ROLLOUT_QUESTION_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [{
      question: 'Which rollout?',
      header: 'Rollout',
      multiSelect: false,
      options: [{ label: 'Move now', description: 'The old path stops today', preview: 'old path: off\nnew path: live' }, { label: 'Run both for a week (Recommended)', description: 'The old path stays as a fallback' }],
    }],
  },
};

async function postHookAwaitingReply(event: string, payload: Record<string, unknown>): Promise<string> {
  if (!endpoint) return '';
  const reply = await fetch(`${endpoint.base}/${event}${endpoint.query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: SESSION_ID, cwd: process.cwd(), ...payload }),
  }).catch(() => null);
  return await reply?.text().catch(() => '') ?? '';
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

function spawnDoneChild(): void {
  postAgentVerb('spawn', { prompt: 'commit done-means.txt', name: DONE_CHILD_NAME, done: DONE_CHILD_LINES });
}

function hitUsageLimit(resetInSeconds = USAGE_LIMIT_RESET_IN_SECONDS): void {
  const resetsAt = Math.floor(Date.now() / 1000) + resetInSeconds;
  appendTranscriptLine({
    type: 'assistant',
    apiError: 'usage_limit_reached',
    apiErrorParams: { rate_limit_info: { resetsAt, rateLimitType: 'seven_day' } },
    message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
  });
  postHook('stopfailure', { hook_event_name: 'StopFailure', error: 'rate_limit' });
  setTitle(IDLE_GLYPH, 'idle');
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
  if (command === 'ask-chat') {
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    const permissionRequest = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch chat-approved.txt' } };
    postHook('permissionrequest', permissionRequest);
    postHook('permissionrequest-conversation', permissionRequest);
    return;
  }
  if (command === 'ask-question-chat') {
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postHook('permissionrequest', ROLLOUT_QUESTION_REQUEST);
    postHook('permissionrequest-conversation', ROLLOUT_QUESTION_REQUEST);
    return;
  }
  if (command === 'ask-questions-stacked' || command === 'ask-questions-multi') {
    const questionRequest = command === 'ask-questions-multi' ? MULTI_SELECT_QUESTION_REQUEST : STACKED_QUESTION_REQUEST;
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postHook('permissionrequest', questionRequest);
    void postHookAwaitingReply('permissionrequest-conversation', questionRequest).then((replyText) => {
      appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${STACKED_ANSWERS_PREFIX}${replyText}` }] } });
      postHook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
      setTitle(IDLE_GLYPH, 'idle');
    });
    return;
  }
  if (command === 'propose-plan') {
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postHook('permissionrequest', PLAN_REQUEST);
    const proposeUntilDecided = (): Promise<string> => postHookAwaitingReply('permissionrequest-plangate', PLAN_REQUEST).then((replyText) => (replyText.includes('"behavior":"deny"') ? proposeUntilDecided() : replyText));
    void proposeUntilDecided().then((replyText) => {
      appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${PLAN_REPLY_PREFIX}${replyText}` }] } });
      postHook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
      setTitle(IDLE_GLYPH, 'idle');
    });
    return;
  }
  if (command === 'ask-mcp-form' || command === 'ask-mcp-link') {
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    void postHookAwaitingReply('elicitation-conversation', command === 'ask-mcp-form' ? FORM_ELICITATION : LINK_ELICITATION).then((replyText) => {
      appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${ELICITATION_REPLY_PREFIX}${replyText}` }] } });
      postHook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
      setTitle(IDLE_GLYPH, 'idle');
    });
    return;
  }
  if (command === 'ask-attention') {
    void postAgentVerb('attention', { note: 'needs FIGMA_ACCESS_TOKEN approved on the vault card' });
    return;
  }
  if (command === 'ask-question-resume') {
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    postHook('permissionrequest', ROLLOUT_QUESTION_REQUEST);
    void postHookAwaitingReply('permissionrequest-conversation', ROLLOUT_QUESTION_REQUEST).then(() => {
      appendTranscriptLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: RESUMED_AFTER_QUESTION_TEXT }] } });
      postHook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
      setTitle(IDLE_GLYPH, 'idle');
    });
    return;
  }
  if (command === 'login-expired') {
    dispatch('work');
    setTimeout(() => postHook('stopfailure', { hook_event_name: 'StopFailure', error: 'authentication_failed', last_assistant_message: 'OAuth token has expired' }), USAGE_LIMIT_DELAY_MS);
    return;
  }
  if (command === 'limit') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    setTimeout(hitUsageLimit, USAGE_LIMIT_DELAY_MS);
    return;
  }
  if (command === 'limit-soon') {
    dispatch('work');
    appendTranscriptLine({ type: 'user', message: { role: 'user', content: command } });
    setTimeout(() => hitUsageLimit(SOON_USAGE_LIMIT_RESET_IN_SECONDS), USAGE_LIMIT_DELAY_MS);
    return;
  }
  if (command.includes(LIMIT_RESET_WAKE_TEXT)) {
    dispatch('work');
    return;
  }
  if (command === '/login') {
    writeRow(LOGIN_MENU_ROW_NUMBER, LOGIN_MENU_TEXT);
    setTimeout(() => postHook('notification', { hook_event_name: 'Notification', notification_type: 'auth_success', message: 'Login successful' }), LOGIN_SUCCESS_DELAY_MS);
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
  if (command === 'away-reply') {
    answerPrompt(command, AWAY_REPLY_TEXT);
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
  if (command === 'spawn-done-child') spawnDoneChild();
  if (command === 'declare-done') {
    void postAgentVerb('done', { lines: [AGENT_DONE_LINE] }).finally(() => {
      postHook('userpromptsubmit', { hook_event_name: 'UserPromptSubmit', prompt: command });
      setTitle(WORKING_GLYPH, 'working');
    });
    return;
  }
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
