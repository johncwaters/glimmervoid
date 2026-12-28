const LANES = [
  { id: 'needs-you', title: 'Needs you', dotColor: 'var(--state-waiting, var(--text-dim))' },
  { id: 'working', title: 'Working', dotColor: 'var(--state-running, var(--text-dim))' },
  { id: 'ready', title: 'Ready', dotColor: 'var(--state-complete, var(--text-dim))' },
  { id: 'idle', title: 'Idle', dotColor: 'var(--state-idle, var(--text-dim))' },
];

const STATE_LABELS = {
  DORMANT: 'Dormant',
  INITIALIZING: 'Starting',
  STARTING: 'Starting',
  RUNNING: 'Working',
  WAITING: 'Needs input',
  IDLE: 'Idle',
  COMPLETE: 'Complete',
  DONE: 'Exited',
  FAILED: 'Failed',
};

const board = { sessions: [], focusedSessionId: null, attention: null };

function laneOf(state) {
  if (state === 'WAITING' || state === 'FAILED') return 'needs-you';
  if (state === 'RUNNING' || state === 'STARTING' || state === 'INITIALIZING') return 'working';
  if (state === 'COMPLETE') return 'ready';
  return 'idle';
}

function stateLabel(state) {
  return STATE_LABELS[state] ?? String(state || 'Unknown').toLowerCase();
}

function stateColor(state) {
  return `var(--state-${String(state || '').toLowerCase()}, var(--text-dim))`;
}

function sessionLabel(session) {
  const trimmedName = typeof session.name === 'string' ? session.name.trim() : '';
  if (trimmedName !== '') return trimmedName;
  const trimmedId = typeof session.id === 'string' ? session.id.trim() : '';
  return trimmedId !== '' ? trimmedId : 'Unnamed session';
}

function sinceMsOf(session) {
  return Number.isFinite(session.stateSinceMs) ? session.stateSinceMs : 0;
}

function compareNeedsYou(left, right) {
  const leftRank = left.state === 'FAILED' ? 0 : 1;
  const rightRank = right.state === 'FAILED' ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  const sinceDiff = sinceMsOf(left) - sinceMsOf(right);
  if (sinceDiff !== 0) return sinceDiff;
  return String(left.id).localeCompare(String(right.id));
}

function compareRecentFirst(left, right) {
  const sinceDiff = sinceMsOf(right) - sinceMsOf(left);
  if (sinceDiff !== 0) return sinceDiff;
  return String(left.id).localeCompare(String(right.id));
}

function sortLaneSessions(laneId, sessions) {
  const comparator = laneId === 'needs-you' ? compareNeedsYou : compareRecentFirst;
  return [...sessions].sort(comparator);
}

function sessionCard(session, focusState) {
  const isFocused = session.id === board.focusedSessionId;
  const card = window.glimmervoid.element('article', isFocused ? 'session focused' : 'session');
  card.dataset.sessionId = session.id;
  const openButton = window.glimmervoid.element('button', 'name', sessionLabel(session));
  openButton.type = 'button';
  openButton.dataset.sessionId = session.id;
  if (isFocused) openButton.setAttribute('aria-current', 'true');
  openButton.addEventListener('click', () => {
    window.glimmervoid.open?.({ sessionId: session.id });
  });
  if (focusState.activeSessionId !== null && session.id === focusState.activeSessionId) {
    focusState.buttonToFocus = openButton;
  }
  const stateBadge = window.glimmervoid.element('span', 'state', stateLabel(session.state));
  stateBadge.style.color = stateColor(session.state);
  card.append(openButton, stateBadge);
  return card;
}

function laneColumn(lane, sessions, focusState) {
  const column = window.glimmervoid.element('section', 'lane');
  column.dataset.lane = lane.id;
  const header = window.glimmervoid.element('div', 'lane-head');
  const title = window.glimmervoid.element('span', 'lane-title');
  const dot = window.glimmervoid.element('span', 'lane-dot');
  dot.style.background = lane.dotColor;
  title.append(dot, document.createTextNode(lane.title));
  const count = window.glimmervoid.element('span', 'lane-count', String(sessions.length));
  header.append(title, count);

  const cards = window.glimmervoid.element('div', 'lane-cards');
  const laneChildren = sessions.length === 0
    ? [window.glimmervoid.element('p', 'lane-empty', 'No sessions')]
    : sortLaneSessions(lane.id, sessions).map((session) => sessionCard(session, focusState));
  cards.append(...laneChildren);
  column.append(header, cards);
  return column;
}

function renderSummary() {
  const attention = board.attention;
  document.getElementById('summary').textContent = attention
    ? `${board.sessions.length} sessions: ${attention.waiting} waiting, ${attention.failed} failed, ${attention.finished} finished`
    : `${board.sessions.length} sessions`;
}

function renderBoard() {
  const hasDocumentFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  const activeSessionId = hasDocumentFocus ? (document.activeElement?.dataset?.sessionId ?? null) : null;
  const focusState = { activeSessionId, buttonToFocus: null };
  const container = document.getElementById('board');
  if (board.sessions.length === 0) {
    container.replaceChildren(window.glimmervoid.element('p', 'empty', 'No sessions are running.'));
    return;
  }
  const sessionsByLane = new Map(LANES.map((lane) => [lane.id, []]));
  for (const session of board.sessions) {
    sessionsByLane.get(laneOf(session.state)).push(session);
  }
  container.replaceChildren(...LANES.map((lane) => laneColumn(lane, sessionsByLane.get(lane.id), focusState)));
  focusState.buttonToFocus?.focus({ preventScroll: true });
}

window.glimmervoid.subscribe(['sessions', 'attention', 'focus', 'theme'], (topic, payload) => {
  if (topic === 'theme') {
    window.glimmervoid.applyTheme(payload);
    return;
  }
  if (topic === 'attention') {
    board.attention = payload;
    renderSummary();
    return;
  }
  if (topic === 'sessions') {
    board.sessions = payload.sessions;
    renderSummary();
    renderBoard();
    return;
  }
  if (topic === 'focus') {
    board.focusedSessionId = payload.sessionId;
    renderBoard();
  }
});
