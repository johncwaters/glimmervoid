const SOURCES = {
  forum: { label: 'PostHog forum', isJudged: false },
  discord: { label: 'Discord', isJudged: true },
};
const SOURCE_IDS = Object.keys(SOURCES);

const POLL_INTERVAL_MS = 30 * 60 * 1000;
const FAILING_POLL_INTERVAL_MS = 60 * 60 * 1000;
const SOONEST_WAKE_MS = 15_000;
const BUSY_POLL_ITEMS = 50;
const ITEMS_PER_POLL_MAX = 200;
const ENTRY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const STATE_SHARE_OF_LIMIT = 0.875;
const JOB_OUTPUT_SHARE_OF_LIMIT = 0.85;

const TITLE_MAX_CHARS = 300;
const BODY_MAX_CHARS = 20_000;
const JUDGED_MESSAGE_MAX_CHARS = 2000;
const REPORT_TEXT_MAX_CHARS = 4000;
const REPORT_BULLETS_MAX = 50;
const REPORT_BULLET_MAX_CHARS = 1000;
const DRAFT_MAX_CHARS = 8000;
const DRAFT_LINKS_MAX = 20;
const NOTIFICATION_TITLE_MAX_CHARS = 120;

const ITEM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHANNEL_NAME = /^[a-z0-9_-]{1,100}$/;
const VERDICTS = ['HIGH', 'MEDIUM', 'LOW'];

const EMPTY_REPORT = { verdict: null, goal: '', checked: [], gaps: [], summary: '', draft: null, error: null };

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function boundedText(value, maxChars) {
  return typeof value === 'string' ? value.trim().slice(0, maxChars) : '';
}

function isoTimeOf(value) {
  const timeMs = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(timeMs) ? null : new Date(timeMs).toISOString();
}

function webUrlOf(value) {
  if (typeof value !== 'string' || value.length > 2000 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
}

function emptyState() {
  const unpolledSource = { watermark: null, error: null, waitingFor: [], failedPolls: 0, pollStartedAt: null, judging: null };
  return {
    v: 1,
    sources: Object.fromEntries(SOURCE_IDS.map((source) => [source, { ...unpolledSource }])),
    entries: {},
    nextPollAtMs: 0,
    researchWait: null,
    isAttentionRaised: false,
    notice: null,
  };
}

function itemOf(source, printed) {
  const { id, title, body, url, author, channel, tags, createdAt, resolved } = recordOf(printed);
  const askedAt = isoTimeOf(createdAt);
  const threadUrl = webUrlOf(url);
  if (typeof id !== 'string' || !ITEM_ID.test(id) || typeof body !== 'string' || askedAt === null || threadUrl === null) return null;
  return {
    key: `${source}:${id}`,
    source,
    title: boundedText(title, TITLE_MAX_CHARS),
    body: body.slice(0, BODY_MAX_CHARS),
    url: threadUrl,
    author: boundedText(author, 100) || 'unknown',
    channel: typeof channel === 'string' && CHANNEL_NAME.test(channel) ? channel : null,
    tags: Array.isArray(tags) ? tags.map((tag) => boundedText(tag, 100)).filter((tag) => tag !== '').slice(0, 20) : [],
    createdAt: askedAt,
    isResolved: resolved === true,
  };
}

function withSource(state, source, changes) {
  return { ...state, sources: { ...state.sources, [source]: { ...state.sources[source], ...changes } } };
}

function withEntry(state, key, changes) {
  return { ...state, entries: { ...state.entries, [key]: { ...state.entries[key], ...changes } } };
}

function withQuestions(state, items, nowMs) {
  const questions = items.filter((item) => state.entries[item.key] === undefined);
  const queued = questions.map((item) => [item.key, {
    item, status: 'queued', ...EMPTY_REPORT, isUnread: false, attempts: 0, runKey: null, hasTimedOut: false, seenAt: new Date(nowMs).toISOString(), finishedAt: null,
  }]);
  return { ...state, entries: { ...state.entries, ...Object.fromEntries(queued) } };
}

function withSoonerPoll(state, isBusy, nowMs) {
  return isBusy ? { ...state, nextPollAtMs: nowMs + SOONEST_WAKE_MS } : state;
}

function withRefreshedItems(state, items) {
  return items.filter((item) => state.entries[item.key] !== undefined).reduce((refreshed, item) => {
    const tracked = refreshed.entries[item.key].item;
    return withEntry(refreshed, item.key, { item: { ...tracked, title: item.title, isResolved: item.isResolved } });
  }, state);
}

function latestTime(times, floor) {
  return times.reduce((latest, time) => (time > latest ? time : latest), floor);
}

function missingKeysOf(event) {
  return event.ok ? [] : event.missingKeys;
}

function failedSource(state, source, event, errorText) {
  const missingKeys = missingKeysOf(event);
  if (missingKeys.length > 0) return withSource(state, source, { pollStartedAt: null, judging: null, error: null, waitingFor: missingKeys });
  const { watermark, pollStartedAt, failedPolls } = state.sources[source];
  return withSource(state, source, {
    watermark: watermark ?? pollStartedAt,
    pollStartedAt: null,
    judging: null,
    error: errorText.slice(0, REPORT_BULLET_MAX_CHARS),
    waitingFor: [],
    failedPolls: failedPolls + 1,
  });
}

function judgeRun(source, items) {
  return {
    run: 'worker:judge',
    key: `judge:${source}`,
    items: items.map((item) => ({ kind: 'community-message', ref: item.key, text: `Posted in #${item.channel ?? 'unknown'}:\n\n${item.body.slice(0, JUDGED_MESSAGE_MAX_CHARS)}` })),
  };
}

function afterPoll(state, source, event, nowMs) {
  const polled = state.sources[source];
  if (polled.pollStartedAt === null) return { state };
  if (!event.ok) return { state: failedSource(state, source, event, event.error) };
  const { items: printedItems, readUntil } = recordOf(event.output);
  if (!Array.isArray(printedItems)) return { state: failedSource(state, source, event, 'The poll printed no list of items') };
  const answeredSource = { pollStartedAt: null, error: null, waitingFor: [], failedPolls: 0 };
  if (polled.watermark === null) return { state: withSource(state, source, { ...answeredSource, watermark: polled.pollStartedAt }) };

  const printed = printedItems.slice(0, ITEMS_PER_POLL_MAX);
  const printedTimes = printed.map((item) => isoTimeOf(recordOf(item).createdAt)).filter((time) => time !== null);
  const watermark = latestTime([...printedTimes, isoTimeOf(readUntil) ?? polled.watermark], polled.watermark);
  const items = printed.map((item) => itemOf(source, item)).filter((item) => item !== null);
  const refreshed = withRefreshedItems(state, items);
  const isBusy = printedTimes.filter((time) => time > polled.watermark).length >= BUSY_POLL_ITEMS;
  const freshItems = items.filter((item) => item.createdAt > polled.watermark && state.entries[item.key] === undefined);
  if (SOURCES[source].isJudged && freshItems.length > 0) {
    return { state: withSource(refreshed, source, { ...answeredSource, judging: { items: freshItems, watermark, isBusy } }), start: [judgeRun(source, freshItems)] };
  }
  return { state: withQuestions(withSource(withSoonerPoll(refreshed, isBusy, nowMs), source, { ...answeredSource, watermark }), freshItems, nowMs) };
}

function judgedKeysOf(output, judgedItems) {
  const { questions } = recordOf(output);
  if (!Array.isArray(questions) || !questions.every((key) => typeof key === 'string')) return null;
  return questions.length === 0 || judgedItems.some((item) => questions.includes(item.key)) ? questions : null;
}

function afterJudge(state, source, event, nowMs) {
  const { judging } = state.sources[source];
  if (judging === null) return { state };
  const questionKeys = event.ok ? judgedKeysOf(event.output, judging.items) : null;
  if (questionKeys === null) return { state: failedSource(state, source, event, `The question judge gave no usable answer for ${SOURCES[source].label}; these messages are checked again next poll`) };
  const questions = judging.items.filter((item) => questionKeys.includes(item.key));
  return { state: withQuestions(withSource(withSoonerPoll(state, judging.isBusy, nowMs), source, { judging: null, watermark: judging.watermark, waitingFor: [] }), questions, nowMs) };
}

function bulletsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.map((bullet) => boundedText(bullet, REPORT_BULLET_MAX_CHARS)).filter((bullet) => bullet !== '').slice(0, REPORT_BULLETS_MAX);
}

function draftOf(value) {
  const { body, publicLinks } = recordOf(value);
  const draftBody = boundedText(body, DRAFT_MAX_CHARS);
  if (draftBody === '') return null;
  return { body: draftBody, publicLinks: Array.isArray(publicLinks) ? publicLinks.map(webUrlOf).filter((url) => url !== null).slice(0, DRAFT_LINKS_MAX) : [] };
}

function reportOf(output) {
  const { verdict, goal, checked, gaps, summary, draft } = recordOf(output);
  if (verdict === 'FAILED') return { ...EMPTY_REPORT, error: ['the research run did not complete', ...bulletsOf(gaps).slice(0, 1)].join(': ') };
  if (!VERDICTS.includes(verdict)) return { ...EMPTY_REPORT, error: 'the research run gave no HIGH, MEDIUM, LOW or FAILED verdict' };
  const shownSummary = boundedText(summary, REPORT_TEXT_MAX_CHARS);
  if (shownSummary === '') return { ...EMPTY_REPORT, error: 'the research run gave no summary' };
  return { verdict, goal: boundedText(goal, REPORT_TEXT_MAX_CHARS), checked: bulletsOf(checked), gaps: bulletsOf(gaps), summary: shownSummary, draft: draftOf(draft), error: null };
}

function draftNotification(title) {
  const shownTitle = title === '' ? 'Untitled question' : title;
  const cutTitle = shownTitle.length > NOTIFICATION_TITLE_MAX_CHARS ? `${shownTitle.slice(0, NOTIFICATION_TITLE_MAX_CHARS - 3)}...` : shownTitle;
  return `High confidence community draft ready: ${cutTitle}`;
}

function afterResearch(state, event, nowMs) {
  const entry = Object.values(state.entries).find((candidate) => candidate.status === 'running' && candidate.runKey === event.key);
  if (entry === undefined) return { state };
  const { key, title } = entry.item;
  const missingKeys = missingKeysOf(event);
  if (missingKeys.length > 0) return { state: { ...withEntry(state, key, { status: 'queued', runKey: null }), researchWait: { key: missingKeys[0], reason: event.error.slice(0, REPORT_BULLET_MAX_CHARS) } } };
  if (!event.ok && event.isTimedOut && !entry.hasTimedOut) return { state: withEntry(state, key, { status: 'queued', runKey: null, hasTimedOut: true }) };
  const report = event.ok ? reportOf(event.output) : { ...EMPTY_REPORT, error: event.error.slice(0, REPORT_BULLET_MAX_CHARS) };
  const finished = withEntry(state, key, {
    ...report, status: report.error === null ? 'ready' : 'error', isUnread: true, runKey: null, hasTimedOut: false, finishedAt: new Date(nowMs).toISOString(),
  });
  const isWorthNotifying = report.verdict === 'HIGH' && report.draft !== null;
  return { state: { ...finished, isAttentionRaised: true }, ...(isWorthNotifying ? { notify: draftNotification(title) } : {}) };
}

function afterRun(state, event, nowMs) {
  const [kind, source] = event.key.split(':');
  if (kind === 'research') return afterResearch(state, event, nowMs);
  if (SOURCES[source] === undefined) return { state };
  return kind === 'poll' ? afterPoll(state, source, event, nowMs) : afterJudge(state, source, event, nowMs);
}

function afterAction(state, action) {
  const { type, key } = recordOf(action);
  const entry = typeof key === 'string' && Object.hasOwn(state.entries, key) ? state.entries[key] : undefined;
  if (entry === undefined) return { state, error: 'That question is no longer tracked' };
  if (type === 'mark-read') return { state: withEntry(state, key, { isUnread: false }) };
  if (type === 'set-aside') return { state: withEntry(state, key, { status: 'aside', isUnread: false, runKey: null }), stop: entry.runKey === null ? [] : [entry.runKey] };
  if (type !== 'rerun') return { state, error: 'This pack has no such action' };
  if (entry.status === 'running') return { state, error: 'The research run for this question is still going' };
  return { state: withEntry(state, key, { ...EMPTY_REPORT, status: 'queued', isUnread: false, runKey: null, hasTimedOut: false, finishedAt: null }) };
}

function afterStart(state, liveRunKeys) {
  const sources = Object.fromEntries(Object.entries(state.sources).map(([source, saved]) => [source, {
    ...saved,
    pollStartedAt: liveRunKeys.includes(`poll:${source}`) ? saved.pollStartedAt : null,
    judging: liveRunKeys.includes(`judge:${source}`) ? saved.judging : null,
  }]));
  const entries = Object.fromEntries(Object.entries(state.entries).map(([key, entry]) => {
    const isLost = entry.status === 'running' && !liveRunKeys.includes(entry.runKey);
    return [key, isLost ? { ...entry, status: 'queued', runKey: null } : entry];
  }));
  return { state: { ...state, sources, entries, researchWait: null, notice: null, nextPollAtMs: 0 } };
}

function afterEvent(state, event, nowMs) {
  if (event.type === 'start') return afterStart(state, event.liveRunKeys);
  if (event.type === 'seen') return { state: { ...state, isAttentionRaised: false } };
  if (event.type === 'action') return afterAction(state, event.action);
  if (event.type === 'run-result') return afterRun(state, event, nowMs);
  return { state };
}

function withDuePolls(state, nowMs, host) {
  if (nowMs < state.nextPollAtMs) return { state, start: [] };
  const idleSources = SOURCE_IDS.filter((source) => state.sources[source].pollStartedAt === null && state.sources[source].judging === null);
  const isEverySourceFailing = SOURCE_IDS.every((source) => state.sources[source].failedPolls >= 2);
  const startedAt = new Date(nowMs).toISOString();
  const polling = idleSources.reduce((polled, source) => withSource(polled, source, { pollStartedAt: startedAt }), state);
  return {
    state: { ...polling, nextPollAtMs: nowMs + (isEverySourceFailing ? FAILING_POLL_INTERVAL_MS : POLL_INTERVAL_MS) },
    start: idleSources.map((source) => ({ run: `job:${source}`, key: `poll:${source}`, input: { since: state.sources[source].watermark ?? startedAt, outputMaxBytes: Math.floor(host.jobOutputMaxBytes * JOB_OUTPUT_SHARE_OF_LIMIT) } })),
  };
}

function researchItems({ source, title, body, url, channel, createdAt }) {
  const facts = [`Source: ${SOURCES[source].label}${channel === null ? '' : `, #${channel}`}`, `Thread: ${url}`, `Asked at: ${createdAt}`].join('\n');
  return [{ kind: 'question-facts', ref: url, text: facts }, { kind: 'question-title', ref: url, text: title }, { kind: 'question-body', ref: url, text: body }];
}

function byAskedAt(first, second) {
  return first.item.createdAt.localeCompare(second.item.createdAt);
}

function withNextResearch(state) {
  const entries = Object.values(state.entries);
  if (state.researchWait !== null || entries.some((entry) => entry.status === 'running')) return { state, start: [] };
  const [next] = entries.filter((entry) => entry.status === 'queued').sort(byAskedAt);
  if (next === undefined) return { state, start: [] };
  const attempts = next.attempts + 1;
  const runKey = `research:${next.item.key}#${attempts}`;
  return { state: withEntry(state, next.item.key, { status: 'running', runKey, attempts }), start: [{ run: 'worker:research', key: runKey, items: researchItems(next.item) }] };
}

function withoutExpiredEntries(state, nowMs) {
  const entries = Object.entries(state.entries).filter(([, entry]) => {
    const isWaiting = entry.status === 'queued' || entry.status === 'running';
    return isWaiting || nowMs - Date.parse(entry.finishedAt ?? entry.seenAt) <= ENTRY_RETENTION_MS;
  });
  return { ...state, entries: Object.fromEntries(entries) };
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function withinStateLimit(state, host) {
  let excessBytes = jsonBytes(state) - host.stateMaxBytes * STATE_SHARE_OF_LIMIT;
  if (excessBytes <= 0) return state;
  const isSettled = (entry) => entry.status !== 'queued' && entry.status !== 'running';
  const entries = Object.values(state.entries).sort(byAskedAt);
  const removable = [...entries.filter(isSettled), ...entries.filter((entry) => entry.status === 'queued')];
  const removedKeys = new Set();
  for (const entry of removable) {
    if (excessBytes <= 0) break;
    removedKeys.add(entry.item.key);
    excessBytes -= jsonBytes(entry);
  }
  const keptEntries = Object.fromEntries(Object.entries(state.entries).filter(([key]) => !removedKeys.has(key)));
  return { ...state, entries: keptEntries, notice: `The list was full, so the ${removedKeys.size} oldest questions were removed.` };
}

function answerTo({ nowMs, event, state: savedState, host }) {
  const state = recordOf(savedState).v === 1 ? savedState : emptyState();
  const handled = afterEvent(state, event, nowMs);
  const polled = withDuePolls(withinStateLimit(withoutExpiredEntries(handled.state, nowMs), host), nowMs, host);
  const researched = withNextResearch(polled.state);
  return {
    state: researched.state,
    start: [...(handled.start ?? []), ...polled.start, ...researched.start],
    stop: handled.stop ?? [],
    wakeAtMs: Math.max(researched.state.nextPollAtMs, nowMs + SOONEST_WAKE_MS),
    isAttentionRaised: researched.state.isAttentionRaised,
    ...(handled.notify === undefined ? {} : { notify: handled.notify }),
    ...(handled.error === undefined ? {} : { error: handled.error }),
  };
}

let inputText = '';
for await (const chunk of process.stdin.setEncoding('utf8')) inputText += chunk;
process.stdout.write(`${JSON.stringify(answerTo(JSON.parse(inputText)))}\n`);
