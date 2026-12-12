import './helpers/isolate-home.ts';
import { myPrsStatus } from '../server/github/core/my-prs-core.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { z } from 'zod';

import { type ClientMessage, ServerMessage } from '../shared/contracts/index.ts';
import {
  type ServerMessageOf,
  CONTROL_FRAME_MAX_BYTES,
} from '../shared/contracts/control-messages.ts';
import { SERVER_MESSAGE_CLASS } from '../shared/contracts/control/message-classes.ts';
import { Session } from '../session/sessions.ts';
import { MyPr, MyPrsStatus } from '../shared/contracts/my-prs.ts';
import { STATES } from '../shared/states.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';

interface ServerPayload {
  type: string;
  [field: string]: unknown;
}

function schemaTypes(schema: typeof ClientMessage | typeof ServerMessage): Set<string> {
  return new Set(schema.options.map((option) => option.shape.type.value));
}

const NOW = 1_777_000_000_000;
const UPDATE_JOURNAL = {
  state: 'staged' as const,
  fromSha: '1111111111111111111111111111111111111111',
  toSha: '0123456789abcdef0123456789abcdef01234567',
  toVersion: '0.24.0',
  channel: 'release' as const,
  steps: [{
    id: 'fetch' as const,
    status: 'succeeded' as const,
    startedAt: NOW,
    finishedAt: NOW + 1,
    outputTail: [],
  }],
  activeStep: null,
  reason: null,
  startedAt: NOW,
  finishedAt: NOW + 2,
};
const SESSION = {
  id: 'session-1',
  name: 'glimmervoid',
  path: '/repo/glimmervoid',
  workingDirectory: '/repo/glimmervoid',
  agent: 'claude-code',
  agentDrawsAlternateScreen: true,
  hasTerminal: true,
  state: STATES.RUNNING,
  stateSince: NOW,
  workElapsedMs: 0,
  workSince: null,
  taskTitle: null,
  taskTitleIsCustom: false,
  dangerouslySkipPermissions: true,
  saneYolo: true,
  snoozeCause: null,
  ephemeral: false,
  attentionOwner: 'operator',
  isWorktree: true, isWorkspace: false,
  resumeSessionId: null,
  activeAgents: 0,
  awaitingBackgroundTasks: false,
  isStopping: false,
  pendingPromptKind: null,
  planGate: null,
  conversationApproval: null,
  chatOutbox: [],
  doneMeans: [],
  agentDoneLines: [],
  mergeStatus: 'none',
  mergeReason: null,
  worktreeNotice: null,
  unseenOutcome: null,
  usageLimit: null,
  accountId: null,
  parent: null,
  isStudioMain: false,
  modelSelection: { agent: 'claude-code', model: 'opus', options: [] },
  effectiveBase: 'develop',
  linkedPrs: [{ repo: 'acme/app', number: 42, url: 'https://github.com/acme/app/pull/42', source: 'hook', linkedAt: NOW }],
  attentionNotes: [{ origin: 'child-kept', note: 'The child worktree was kept because it holds uncommitted work', at: NOW }],
  auditLog: [],
};

const REAL_SERVER_PAYLOADS: ServerPayload[] = [
  { type: 'snapshot', sessions: [SESSION], serverBuild: 'build-1' },
  { type: 'session-status', id: 'session-1', session: 'glimmervoid', timestamp: NOW, transition: { from: STATES.IDLE, to: STATES.RUNNING, event: 'user_input' }, skipPerms: true, saneYolo: false, activeAgents: 2, awaitingBackgroundTasks: true, unseenOutcome: 'failed', pendingPromptKind: 'permission' },
  { type: 'session-added', id: 'session-1', session: 'glimmervoid', path: '/repo/glimmervoid', agent: 'claude-code', state: STATES.DORMANT, stateSince: NOW, skipPerms: true, saneYolo: true, worktree: false, resumeSessionId: null },
  { type: 'session-removed', id: 'session-1', session: 'glimmervoid' },
  { type: 'session-close-confirm', id: 'session-1', mergeStatus: 'pending-review' },
  { type: 'session-renamed', id: 'session-1', oldName: 'old', newName: 'glimmervoid' },
  { type: 'session-secret-request', id: 'session-1', card: { names: ['OPENAI_API_KEY'], reason: 'To call the model', phase: 'asking', readingName: null, missingNames: [], rejectedNames: [], from: '1Password, vault Dev', failure: null } },
  { type: 'secret-requests-snapshot', requests: { 'session-1': { names: ['OPENAI_API_KEY'], reason: null, phase: 'needs-source', readingName: null, missingNames: [], rejectedNames: [], from: null, failure: null } } },
  { type: 'secret-approvals', projects: [{ project: '/repo/glimmervoid', approvals: [{ name: 'OPENAI_API_KEY', isAllowed: true }] }], ageFileNames: ['GH_TOKEN'] },
  { type: 'secret-source-test-result', requestId: 'r1', ok: false, message: '1Password did not sign in', detail: '[ERROR] not signed in' },
  { type: 'github-connection-result', requestId: 'r1', connection: { state: 'awaiting-code', userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresAtMs: NOW + 900_000 } },
  { type: 'commit-signing-result', requestId: 'r1', status: { state: 'registered', fingerprint: 'SHA256:2ab9wBZAGTUKqm6V2WXzZXnPb0Bd9cpyAEXrbUuZ3hQ', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl', login: 'octo-carbon', canRegister: true, isSwitchedOff: false, githubState: 'connected', problem: null, identity: { name: 'Octo Carbon', email: '7+octo-carbon@users.noreply.github.com' } } },
  { type: 'host-ready-changed', timestamp: 1 },
  { type: 'host-ready-result', requestId: 'r1', hostReady: { rows: [{ id: 'github', state: 'ready', text: 'Connected as octo-cat.', fix: null }, { id: 'commit-signing', state: 'needs-action', text: 'Off, so commits show as Unverified on GitHub.', fix: 'set-up-signing' }] } },
  { type: 'session-title', id: 'session-1', taskTitle: 'Fix dashboard', isCustom: false },
  { type: 'session-prs', id: 'session-1', linkedPrs: [{ repo: 'PostHog/glimmervoid', number: 42, url: 'https://github.com/PostHog/glimmervoid/pull/42', source: 'hook', linkedAt: NOW }] },
  { type: 'session-done-lines', id: 'session-1', agentDoneLines: [{ text: 'login tests pass', command: 'npm test -- login' }, { text: 'the redirect keeps the query string', command: 'npm test -- redirect' }] },
  { type: 'session-wakes', id: 'session-1', wakes: [{ id: 'w4', kind: 'cron', pattern: '0 9 * * 1-5', text: 'run nightly QA and report', nextFireAt: NOW, nextFire: '09:00 tomorrow (in 14h)' }] },
  { type: 'session-modified', id: 'session-1', session: 'glimmervoid', path: '/repo/glimmervoid', agent: 'claude-code', state: STATES.DORMANT, stateSince: NOW, skipPerms: true, saneYolo: true, worktree: false, resumeSessionId: null },
  { type: 'session-git', id: 'session-1', worktree: true },
  { type: 'session-status', id: 'session-1', session: 'glimmervoid', timestamp: NOW, unseenOutcome: null },
  { type: 'session-merge-status', id: 'session-1', session: 'glimmervoid', mergeStatus: 'pending-review', reason: null, parked: false, timestamp: NOW },
  { type: 'session-worktree-blocked', id: 'session-1', session: 'glimmervoid', branch: 'develop', notice: 'missing branch', timestamp: NOW },
  { type: 'session-worktree-ready', id: 'session-1', session: 'glimmervoid', branch: 'glimmervoid/session/1', base: 'develop', timestamp: NOW },
  { type: 'diff-file', requestId: 'request-diff-file-1', id: 'session-1', path: 'a.ts', ok: true, oldContents: 'old', newContents: null },
  {
    type: 'review-state',
    id: 'session-1',
    state: {
      version: 1,
      viewedHashByPath: { 'a.ts': 'a'.repeat(40) },
      comments: [{
        id: 'c-0123abcd', path: 'a.ts', side: 'new', line: 3, lineText: 'const a = 1;', text: 'Name this', sentAt: NOW,
        status: 'resolved', resolvedBy: 'agent', replies: [{ text: 'Renamed', at: NOW }],
      }],
    },
  },
  { type: 'review-result', requestId: 'review-send-comment-1', ok: false, error: 'The comment was saved, but it could not be sent to the agent (destroyed)', appliedSeq: 1 },
  { type: 'session-diff', id: 'session-1', patch: 'patch', contentHashByPath: { 'a.ts': 'db44dc0c', 'gone.ts': null }, generatedPaths: ['package-lock.json'], hasCommits: true, commits: [{ member: null, sha: 'db44dc0c9a0f4b1b8f0f6b1c2d3e4f5a6b7c8d9e', subject: 'Fix dashboard', isSigned: true }], bases: [{ member: null, ref: 'origin/main', sha: 'db44dc0c', verified: true }] },
  { type: 'session-diff-error', id: 'session-1', message: 'git diff HEAD timed out after 15000ms' },
  { type: 'change-map', id: 'session-1', map: { sessionId: 'session-1', sig: 'sig-1', generatedAt: NOW, repos: [] } },
  { type: 'session-review', id: 'session-1', result: { sessionId: 'session-1', sig: 'sig-1', reviewer: { agent: 'codex', model: null }, status: 'done', verdict: 'REQUEST CHANGES', summary: 'One defect blocks.', findings: [{ path: 'src/a.ts', line: 3, side: 'RIGHT', severity: 'HIGH', reviewer: 'logic', disposition: 'ACTIONABLE', body: 'Off by one.' }], error: null, startedAt: NOW, finishedAt: NOW } },
  { type: 'verification-run', id: 'session-1', run: { sessionId: 'session-1', sig: 'sig-1', status: 'failed', checks: [{ id: 'test', command: 'npm test', status: 'fail', exitCode: 1, outputTail: 'not ok 1' }], finishedAt: NOW } },
  { type: 'session-changed', id: 'session-1', sig: 'sha' },
  { type: 'debug-state-response', id: 'session-1', payload: { state: STATES.RUNNING } },
  { type: 'session-trace-response', id: 'session-1', records: [], start: 0, next: 0, reset: false, path: '/traces/session-1.jsonl' },
  { type: 'session-trace-changed', id: 'session-1' },
  { type: 'session-docs-changed', id: 'session-1', docs: [{ path: '/repo/drafts/post.md', name: 'drafts/post.md', surfacedAt: NOW }] },
  { type: 'session-docs-snapshot', sessions: { 'session-1': [{ path: '/repo/drafts/post.md', name: 'drafts/post.md', surfacedAt: NOW }] } },
  { type: 'session-doc-response', requestId: 'session-doc-read-1', id: 'session-1', path: '/repo/drafts/post.md', ok: true, text: '# Draft', hash: 'abc' },
  { type: 'session-doc-asset-response', requestId: 'session-doc-asset-read-1', id: 'session-1', path: '/repo/drafts/post.md', src: 'img/chart.png', ok: true, mime: 'image/png', base64: 'iVBORw0K' },
  { type: 'session-doc-save-result', requestId: 'session-doc-save-1', id: 'session-1', path: '/repo/drafts/post.md', ok: false, conflict: true, error: 'the file changed on disk since it was opened, so reload it before saving', appliedSeq: 1 },
  { type: 'session-doc-open-result', requestId: 'session-doc-open-1', id: 'session-1', path: 'src/app.ts', ok: true, appliedSeq: 1 },
  { type: 'session-preview-changed', id: 'session-1', port: 5173 },
  { type: 'session-previews-snapshot', ports: { 'session-1': 5173 } },
  { type: 'session-displays-changed', id: 'session-1', display: { title: 'Signups', root: 'channels', elements: { channels: { type: 'bar-chart', title: 'Signups by channel', bars: [{ label: 'Organic', value: 2410 }] } }, postedAt: NOW }, closedAt: null },
  { type: 'session-display-close-result', requestId: 'req-1', id: 'session-1', ok: true, appliedSeq: 1 },
  { type: 'session-displays-snapshot', sessions: { 'session-1': { display: null, closedAt: NOW } } },
  { type: 'notify', session: 'session-1', category: 'complete', message: 'finished', escalationCount: 0 },
  {
    type: 'update-status', updateAvailable: true, current: '0.23.1', latest: '0.24.0', currentSha: null,
    latestSha: '0123456789abcdef0123456789abcdef01234567', releaseUrl: 'https://example.test/release',
    command: 'npm install', flavor: 'npm-global', platform: 'linux', installedBranch: null, upstream: null, isTreeClean: null,
    lastCheckAt: NOW, channel: 'release', reason: null, deprecation: 'Versions below 0.24.0 are unsafe.', managedBy: null,
    journalSummary: { state: 'staged', activeStep: null, reason: null, startedAt: NOW, finishedAt: NOW + 2 },
    applyRefusal: { reason: 'already-staged', message: 'Restart to apply the staged update.' },
  },
  { type: 'update-progress', journal: UPDATE_JOURNAL },
  { type: 'update-action-result', requestId: 'upd-1', ok: true, error: null, appliedSeq: 1 },
  { type: 'post-turn-leftovers', repositories: ['/repos/one'], command: "git -C '/repos/one' rm --cached -q -- '.glimmervoid/post-turn/one.json'" },
  { type: 'post-turn-leftovers', repositories: [], command: '' },
  { type: 'error', message: 'refused' },
  { type: 'session-error', id: 'session-1', session: 'glimmervoid', message: 'failed' },
  { type: 'settings', requestId: 'settings-1', settings: { debugMode: false } },
  { type: 'settings-error', requestId: 'settings-1', message: 'invalid', appliedSeq: 1 },
  { type: 'settings-updated', requestId: 'settings-1', settings: { debugMode: true } },
  { type: 'telegram-test-result', requestId: 'telegram-test-1', ok: false, error: 'Telegram answered 401: Unauthorized', telegramDelivery: { setupWarning: null, lastFailure: { message: 'Telegram answered 401: Unauthorized', failedAt: NOW } } },
  { type: 'telegram-test-result', requestId: 'telegram-test-2', ok: false, error: 'Telegram is not running on this server.', telegramDelivery: null },
  { type: 'pong', requestId: 'ping-1' },
  { type: 'agent-accounts-result', requestId: 'accounts-2', ok: true, accountId: 'claude-a1b2c3', error: null, appliedSeq: 1 },
  { type: 'agent-accounts', requestId: 'accounts-1', accounts: [{ accountId: 'claude-a1b2c3', agent: 'claude-code', label: 'Team Max', plan: 'Team Max', detail: null, login: { state: 'signed-in', verificationUrl: null, userCode: null, needsPastedCode: false, reason: null }, usedBy: [], isPending: false, isDefault: true, lanes: ['team-review'] }], error: null },
  { type: 'agents-listed', requestId: 'agents-1', agents: [{ id: 'claude-code', label: 'Claude Code', resolvable: true }] },
  { type: 'start-picks', requestId: 'picks-1', picks: { version: 2, agentByPath: { '/repos/one': { agentId: 'codex', startedAtMs: 1761740000000 } }, selectionByAgent: { codex: { selection: { agent: 'codex', model: 'gpt-5.6', options: [{ id: 'effort', value: 'high' }] }, pickedAtMs: 1761740000000, configuredAtPick: { model: 'gpt-5.6', effort: null } } } } },
  { type: 'github-teams-listed', requestId: 'teams-1', viewer: 'octocat', teams: [{ org: 'PostHog', slug: 'team-devex', name: 'DevEx' }], orgs: ['PostHog'], error: null },
  { type: 'repo-roots-scanned', requestId: 'roots-1', directories: [{ root: '/repo', projects: [{ name: 'glimmervoid', path: '/repo/glimmervoid' }] }] },
  { type: 'repository-clones-result', requestId: 'clone-1', error: null, appliedSeq: 1 },
  { type: 'repository-clones', jobs: [{ source: 'https://github.com/owner/repo.git', name: 'owner/repo', state: 'cloning', progress: 'Receiving objects 45%' }] },
  { type: 'repository-clones', jobs: [{ source: 'owner/repo', name: 'owner/repo', state: 'failed', progress: '', error: 'git clone failed' }] },
  { type: 'folders-listed', requestId: 'folders-1', folder: '/repo', entries: [{ name: 'glimmervoid', path: '/repo/glimmervoid/', isGit: true }] },
  { type: 'github-repos-listed', requestId: 'github-1', source: 'gh', repos: [{ fullName: 'owner/repo', cloneUrl: 'https://github.com/owner/repo.git', isPrivate: false, pushedAt: null }] },
  { type: 'conversations', requestId: 'conversations-1', id: 'session-1', current: null, conversations: [{
    id: 'conversation-1',
    title: 'Fix contracts',
    cwd: '/repo/glimmervoid',
    worktreePath: '/repo/glimmervoid',
    worktreeName: 'glimmervoid',
    gitBranch: 'refs/heads/feat/typed-contracts',
    mtime: NOW,
  }] },
  { type: 'resume-conversation-ack', id: 'session-1', resumeSessionId: 'conversation-1', ok: true, appliedSeq: 1 },
  { type: 'health-snapshot', stats: { process: {}, sessions: {}, websockets: {} } },
  { type: 'radar-status', ts: NOW, intervalMinutes: 15, projects: [], investigations: [] },
  { type: 'radar-investigation-activity', projectId: 7, issueId: 'issue-1', inFlight: true, startedAt: NOW, trail: [{ at: NOW, tool: 'Read', detail: 'server/a.ts' }] },
  { type: 'radar-investigation-finished', projectId: 7, issueId: 'issue-1', verdict: 'NEEDS_HUMAN', summaryLine: 'the retry path double-fires', startedAt: NOW, trail: [{ at: NOW, tool: 'Read', detail: 'server/a.ts' }] },
  { type: 'radar-report', requestId: 'posthog-1', ok: true, found: true, issueId: 'issue-1', format: 'markdown', content: 'report' },
  { type: 'radar-open-session-result', requestId: 'posthog-2', ok: true, error: null, sessionId: 'session-1' },
  { type: 'open-team-review-session-result', requestId: 'team-review-2', ok: true, error: null, key: 'acme/app#7', sessionId: 'session-3', sessionName: 'pr-app-7-fix-login', pending: false, existing: false },
  { type: 'radar-issue-action-result', requestId: 'posthog-3', ok: true, error: null, status: 'resolved' },
  { type: 'telemetry-deletion-result', requestId: 'telemetry-1', ok: true },
  { type: 'team-review-action-result', requestId: 'review-1', key: 'PostHog/wizard#1350', ok: true },
  { type: 'community-action-result', requestId: 'community-1', key: 'forum:4', ok: false, error: 'The research run for this question is still going' },
  { type: 'open-community-session-result', requestId: 'community-2', ok: true, error: null, key: 'forum:4', sessionId: 'session-9', sessionName: 'Community: Send events from a server', pending: false },
  { type: 'community-status', ts: NOW, configured: true, intervalMinutes: 5, error: null, entries: [{
    item: { key: 'posthog-community:forum:4', source: 'posthog-community:forum', title: 'Send events from a server', body: 'How do I send events from a server?', url: 'https://posthog.com/forum/p/question-4', author: 'Asker', channel: 'ask-the-hogs', tags: ['API & SDKs'], createdAt: '2026-10-28T12:01:00Z', resolved: true },
    status: 'ready', verdict: 'HIGH', summary: 'The docs answer it.', goal: 'Send events from a server', checked: ['the capture docs show the endpoint'], gaps: [],
    draft: { body: 'Use the capture endpoint.', publicLinks: ['https://posthog.com/docs'] }, attempts: 1, seenAt: '2026-10-28T12:05:00Z', finishedAt: '2026-10-28T12:06:00Z',
  }], sources: [{ id: 'posthog-community:forum', label: 'PostHog forum', iconUrl: 'data:image/svg+xml;base64,PHN2Zy8+', color: { dark: '#f9bd2b', light: '#b7791f' }, error: null, waitingFor: [] }] },
  { type: 'github-polling-refresh-result', requestId: 'refresh-1', ok: true, appliedSeq: 1 },
  { type: 'my-pr-merge-result', requestId: 'merge-1', key: 'PostHog/wizard#1350', ok: false, error: 'Checks are failing' },
  { type: 'my-pr-keep-mergeable-result', requestId: 'toggle-1', key: 'PostHog/wizard#1350', ok: true, appliedSeq: 1 },
  { type: 'my-pr-merge-when-ready-result', requestId: 'queue-1', key: 'PostHog/wizard#1350', ok: true, appliedSeq: 1 },
  { type: 'pr-flow-dispose-result', requestId: 'flow-1', ok: true, appliedSeq: 1 },
  { type: 'pr-flow-save-rule-result', requestId: 'flow-save-1', ok: true },
  { type: 'pr-flows-status', handledByPr: { 'PostHog/wizard#1350': [{ itemKey: 'src/a.ts:10:PRRT_1', dismissalKeys: ['abc123'], action: 'dismiss', location: 'src/a.ts:10', reason: 'Validated upstream', at: NOW, ruleName: null, threadIds: ['PRRT_1'] }] }, warnings: [], pendingApprovals: [], sourceRunsByPr: {}, reviewItemsByPr: {}, actions: [], actionRunsByPr: {}, prActionsByPr: { 'PostHog/wizard#1350': [{ id: 'agent-merge', label: 'Merge via agent' }] }, prActionRunsByPr: { 'PostHog/wizard#1350': [{ actionId: 'agent-merge', label: 'Merge via agent', state: 'started', message: 'https://example.test/tasks/1' }] } },
  { type: 'radar-archive-investigation-result', requestId: 'posthog-4', ok: true, error: null },
  { type: 'radar-approve-fix-result', requestId: 'posthog-5', ok: true, error: null, sessionId: 'session-1', sessionName: 'Radar fix web #1' },
  { type: 'radar-dismiss-fix-result', requestId: 'posthog-6', ok: false, error: 'That investigation has no fix waiting for approval' },
  { type: 'team-review-status', ts: NOW, configured: true, drafts: [{
    key: 'PostHog/wizard#1350', repo: 'PostHog/wizard', number: 1350, title: 'Improve agent detection',
    url: 'https://github.com/PostHog/wizard/pull/1350', author: 'teammate', requestSource: 'team', tier: 'stamp', reasons: ['12 counted lines in 1 files'],
    reviewedHead: 'a'.repeat(40), verdict: 'APPROVE', summary: 'Looks right', body: 'Matches the description.',
    comments: [{ path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'Nit' }], status: 'ready',
  }], inFlight: [{
    key: 'PostHog/wizard#1351', repo: 'PostHog/wizard', number: 1351, title: 'Tighten retries',
    url: 'https://github.com/PostHog/wizard/pull/1351', author: 'teammate', requestSource: 'team', tier: 'full', reasons: ['touches auth'],
    head: 'b'.repeat(40), phase: 'reviewing', startedAt: NOW, deadlineAt: NOW + 900000, toolCalls: 2,
    recentSteps: [{ at: NOW, tool: 'Read', detail: 'src/retry.ts' }],
  }], queued: [{
    key: 'PostHog/wizard#1352', repo: 'PostHog/wizard', number: 1352, title: 'Move files',
    url: 'https://github.com/PostHog/wizard/pull/1352', author: 'teammate', requestSource: 'team',
  }] },
  { type: 'my-prs-status', ts: NOW, configured: true, viewer: 'alice', prs: [], error: null },
  { type: 'github-prs', ts: NOW, prs: {}, freshness: { lastRefreshedAt: null, error: null } },
  { type: 'usage-sessions', ts: NOW, pricingSource: 'bundled', sessions: [{ id: 'session-1', tokens: 123, costUSD: 0.5, officialCostUSD: null }] },
  { type: 'session-meter', id: 'session-1', ts: NOW, model: 'Opus 5.5', effort: 'medium', contextTokens: 38710, contextWindow: 1000000, callCostUSD: 0.0193, outputStyle: 'default' },
  {
    type: 'usage-report',
    requestId: 'usage-1',
    ts: NOW,
    tz: 'UTC',
    ranges: {
      today: { costUSD: 0, previousCostUSD: null, daily: [], byAgent: [], byModel: [], byProject: [], byLane: null },
      week: { costUSD: 0, previousCostUSD: null, daily: [], byAgent: [], byModel: [], byProject: [], byLane: null },
      month: { costUSD: 0, previousCostUSD: null, daily: [], byAgent: [], byModel: [], byProject: [], byLane: null },
    },
    coverage: [{ vendor: 'claude', files: 1, lastEntryMs: NOW, limitSource: 'statusline', costSource: 'list-price' }],
    budget: null,
    pricing: { source: 'snapshot', fetchedAt: null, missing: [] },
    scan: { dirs: [], files: 0, entries: 0, lastScanMs: null, partial: false, outcome: 'complete', ioFailures: 0 },
    warning: null,
    error: null,
  },
  { type: 'plan-limits', ts: NOW, fiveHour: { pct: 10, resetsAtMs: NOW + 1000 }, sevenDay: null, source: 'statusline' },
  { type: 'account-plan-limits', ts: NOW, fiveHour: { pct: 40, resetsAtMs: NOW + 1000 }, sevenDay: null, source: 'statusline', vendor: 'claude', accountId: 'claude-a1b2c3' },
  { type: 'client-trust', trust: 'local' },
  { type: 'whiteboards-snapshot', boards: [{ id: 'board-1', title: 'Ingest plan', version: 3, updatedAt: NOW, project: null, isArchived: false, connectedSessionIds: ['session-1'], queuedBySessionId: { 'session-1': 2 }, link: { path: 'boards/ingest', state: 'in-sync', text: 'In sync with the folder' } }] },
  { type: 'whiteboard-removed', boardId: 'board-1' },
  {
    type: 'whiteboard-tiles', boardId: 'board-1', version: 4, elementCount: 1, backdrop: null, elementsInView: null,
    latestAgentChange: { at: NOW, change: { author: { id: 'session-1', name: 'Claude' }, boxes: [{ id: 'frame-1', title: 'Ingest', rect: { x: 0, y: 0, width: 400, height: 300 } }] } },
    head: { id: 'board-1', title: 'Ingest plan', version: 4, caption: null, legend: [], codeSessionId: null, project: null, link: null, createdAt: NOW, updatedAt: NOW, archivedAt: null },
    chrome: { legend: [], caption: null, plan: null, pinnedOffsetY: 0, bounds: { x: 0, y: 0, width: 400, height: 300 } },
    tiles: [{ key: { chunkX: 0, chunkY: 0, lod: 'full', level: 0 }, elements: [{ paintOrder: 0, element: { kind: 'frame', id: 'frame-1', title: 'Ingest', stackedBoxCount: null, x: 0, y: 0, width: 400, height: 300, titleObstacle: { x: 0, y: 0, width: 400, height: 26 } } }], raster: null }],
  },
  {
    type: 'whiteboard-tile-diff', boardId: 'board-1', fromVersion: 4, toVersion: 5, elementCount: 0, backdrop: null,
    head: { id: 'board-1', title: 'Ingest plan', version: 5, caption: null, legend: [], codeSessionId: null, project: null, link: null, createdAt: NOW, updatedAt: NOW, archivedAt: null },
    diff: { changed: [], removedIds: ['frame-1'], rasters: [], chrome: null },
  },
  {
    type: 'whiteboard-agent-change', boardId: 'board-1', version: 5,
    at: NOW,
    change: { author: { id: 'session-1', name: 'checkout fix' }, boxes: [{ id: 'shown-1', title: 'login.png', rect: { x: 40, y: 80, width: 480, height: 300 } }] },
  },
  { type: 'whiteboard-read-result', requestId: 'wb-read-1', ok: true, error: null },
  {
    type: 'whiteboard-result', requestId: 'wb-1', ok: true, error: null, appliedSeq: 1,
    board: {
      id: 'board-1', title: 'Ingest plan', version: 1, caption: null, legend: [], codeSessionId: null, project: null, link: null,
      elements: { parse: { kind: 'box', id: 'parse', title: 'Parse feed', icon: null, lines: [], refs: [], change: 'none', was: null, order: 0, place: { at: { x: 40, y: 40 } }, shape: 'box', borderless: null, tone: null, role: null, textSize: 'M', titleGradient: false, fullBleed: false, autoplay: false, backdrop: false, feeds: [], angle: 0, ask: null, pullRequest: null, author: null, refHashes: {}, device: null, fit: 'fill', media: null, params: {}, width: null, height: null, step: null } },
      createdAt: NOW, updatedAt: NOW, archivedAt: null,
    },
    summary: { id: 'board-1', title: 'Ingest plan', version: 1, updatedAt: NOW, project: null, isArchived: false, connectedSessionIds: [], queuedBySessionId: {}, link: null },
    patch: {
      boardId: 'board-1', fromVersion: 0, toVersion: 1, author: { id: 'operator', name: 'operator' }, updatedAt: NOW,
      diff: { fields: { title: 'Ingest plan' }, elements: { parse: ['patch', { place: { at: { x: 40, y: 40 } } }], old: ['remove'] } },
      before: { fields: { title: 'Ingest' }, elements: { parse: { kind: 'box', id: 'parse', title: 'Parse feed', icon: null, lines: [], refs: [], change: 'none', was: null, order: 0, place: { at: { x: 0, y: 0 } }, shape: 'box', borderless: null, tone: null, role: null, textSize: 'M', titleGradient: false, fullBleed: false, autoplay: false, backdrop: false, feeds: [], angle: 0, ask: null, pullRequest: null, author: null, refHashes: {}, device: null, fit: 'fill', media: null, params: {}, width: null, height: null, step: null }, old: null } },
      places: [{ after: null, ids: ['old'] }],
    },
  },
  { type: 'session-worktree-warning', id: 'session-1', session: 'Session 1', branch: 'glimmervoid/session/session-1', notice: 'offline', timestamp: NOW },
  { type: 'shutting-down' },
  { type: 'restarting' },
  {
    type: 'hooks-report', requestId: 'r1', ts: NOW,
    hooks: [{ id: 'h1', name: 'lint', event: 'PostToolUse', matcher: 'Edit', type: 'command', command: 'npm run lint', enabled: true }],
    builtinByAgent: [{ agentId: 'claude-code', label: 'Claude Code', isBestEffort: false, version: null, unavailableReason: null, rows: [{ event: 'Stop', matcher: null, purpose: 'Status detection: the turn finished' }] }],
    agentNotes: [{ name: 'Board changes', carriedBy: 'UserPromptSubmit', firesWhen: 'a connected board changed', text: 'Board "<title>" (<board id>) changed since your last read:', isTemplate: true }],
    events: [{ name: 'PostToolUse', matcher: 'tool name (regex)', description: 'After a tool succeeds.' }],
    projects: [{ id: 'p1', name: 'glimmervoid', agent: 'claude-code' }],
    limits: { maxTimeoutSec: 600 },
    error: null,
  },
  { type: 'save-hook-result', requestId: 'r2', ok: true, error: null, hook: { id: 'h1' }, appliedSeq: 1 },
  { type: 'session-action-result', requestId: 'r5a', id: 's1', ok: true, error: null, appliedSeq: 1 },
  { type: 'add-session-result', requestId: 'r6', ok: false, error: '/repos/notes is not a git repository', reason: 'not-git', appliedSeq: 1 },
  { type: 'switch-session-account-result', requestId: 'r7', id: 's1', ok: false, error: 'Team Max is signed out.', needsSignIn: true, appliedSeq: 1 },
  { type: 'switch-session-agent-result', requestId: 'r7a', id: 's1', ok: true, appliedSeq: 1 },
  { type: 'wake-at-limit-reset-result', requestId: 'r8', id: 's1', ok: false, error: 'this session already holds 10 pending wakes (w1, w2); cancel one first', appliedSeq: 1 },
  { type: 'switch-session-model-result', requestId: 'r8', id: 's1', ok: false, error: 'The agent is mid-turn. Switch the model once it finishes.', appliedSeq: 1 },
  { type: 'chat-send-result', requestId: 'r9', id: 's1', ok: false, error: '20 messages are already waiting, so this one was not queued.', acceptedAt: 1794958999757, appliedSeq: 1 },
  { type: 'chat-cancel-result', requestId: 'r10', id: 's1', cancelledTexts: ['Typed over', 'Waits behind the failure'], cancelledAttachments: [], appliedSeq: 1 },
  { type: 'start-remote-setup-result', requestId: 'r8', ok: true, error: null, sessionId: 'remote-setup-0b1c', sessionName: 'Remote host setup', appliedSeq: 1 },
  { type: 'remove-session-result', requestId: 'r7', ok: false, error: 'Branch feature in Coder workspace gv-0123456789ab has commits that are not pushed', canDiscardWork: true, appliedSeq: 1 },
  { type: 'delete-hook-result', requestId: 'r3', ok: false, error: 'Unknown hook', appliedSeq: 1 },
  { type: 'workspace-repos', requestId: 'r4', id: 'session-1', ok: true, repos: ['/repos/one', '/repos/two'], error: null },
  { type: 'set-workspace-repos-result', requestId: 'r5', id: 'session-1', ok: false, error: 'two has uncommitted changes. Commit or discard them before removing it from the workspace.', appliedSeq: 1 },
  { type: 'hooks-updated', count: 1 },
  { type: 'star-hint' },
  { type: 'packs-status', warnings: [], sources: [{ url: 'https://example.test/team/packs', slug: 'example.test-team-packs', dir: '/home/me/.glimmervoid/pack-sources/example.test-team-packs', isBuiltIn: false, packs: [{ name: 'night-shift', dir: '/home/me/.glimmervoid/pack-sources/example.test-team-packs/night-shift', isEnabled: true, version: 1, description: 'Themes only.', kinds: ['2 themes'], iconDataUrl: null , themeSwatches: [], previewDataUrl: null }], error: null }], packs: [
    { name: 'ci-board', version: 3, description: null, dir: '/home/me/.glimmervoid/packs/ci-board', state: 'pending', fingerprint: 'f'.repeat(64), files: ['pack.json'], needs: ['program gh'], missingRequires: [], prFlows: null, themes: [{ id: 'night-shift', label: 'Night Shift', mode: 'dark', swatch: { bg: '#07060b', card: '#100e17', text: '#d9d4ea', accent: '#8f7cf0' } }], previewDataUrl: null, panels: [{ id: 'board', label: 'CI', reads: ['sessions'], acts: ['reviews'] }], launchers: [{ id: 'triage', label: 'Triage CI', project: 'acme/api', agent: 'codex', model: 'gpt-6.1-sol', effort: 'low', prompt: 'Triage the failing CI runs.', schedule: '0 9 * * 1-5' }], sessions: { dangerouslySkipPermissions: true }, statusUrls: ['https://www.githubstatus.com/api/v2/summary.json'], agent: { context: { path: 'CONTEXT.md', text: 'Our CI map.\n' }, skills: [{ name: 'triage', path: 'skills/triage', text: '---\nname: triage\n---\nTriage CI.\n' }] }, mcpServers: [{ name: 'ci-tools', url: 'https://mcp.example.test/mcp', notes: ['Replaces your own ci-tools server in Claude Code sessions'] }], hooks: [], settings: [{ key: 'CI_TOKEN', label: 'CI token', kind: 'secret', hint: null, commands: ['pr-source:ci'] }], jobs: [{ id: 'poll', label: 'Poll CI', schedule: '*/15 * * * *', command: ['node', '/home/me/.glimmervoid/packs/ci-board/poll.mjs'] }], community: { product: 'Acme', docsDomains: ['docs.acme.test'], sources: [{ id: 'forum', label: 'Acme forum', command: ['node', 'forum.mjs'], isJudged: false }] }, errors: [], isPlacedByHand: false },
    { name: 'broken', version: null, description: null, dir: '/home/me/.glimmervoid/packs/broken', state: 'invalid', fingerprint: null, files: [], needs: [], missingRequires: [], prFlows: null, themes: [], previewDataUrl: null, panels: [], launchers: [], sessions: null, statusUrls: [], agent: null, mcpServers: [], hooks: [], settings: [], jobs: [], community: null, errors: ['there is no pack.json'], isPlacedByHand: true },
  ], themes: [], panels: [{ viewId: 'pack:ci-board/board', id: 'board', pack: 'ci-board', label: 'CI', entryUrl: '/packs/ci-board/abc/files/panel/index.html', iconUrl: null, reads: ['sessions'], acts: ['reviews'] }], launchers: [{ pack: 'ci-board', id: 'triage', label: 'Triage CI', agent: 'codex', model: 'gpt-6.1-sol', effort: 'low', project: 'acme/api', disabledReason: null }], providers: [{ url: 'https://www.githubstatus.com/api/v2/summary.json', name: 'GitHub', incidents: [{ name: 'Actions delayed', status: 'investigating', impact: 'minor', updatedAtMs: 1761740000000, url: 'https://stspg.io/abc' }], checkedAtMs: 1761740060000, error: null }] },
  { type: 'pack-approve-result', requestId: 'pack-1', ok: false, error: 'That pack changed or is already approved; check the list again.', appliedSeq: 1 },
  { type: 'pack-request-dismiss-result', requestId: 'pack-2', ok: true },
  { type: 'pack-data-result', requestId: 'pack-2', ok: true, data: { sort: 'newest', pinned: ['acme/api#12'] } },
  { type: 'pack-data-set-result', requestId: 'pack-2b', ok: true, data: { sort: 'newest', pinned: ['acme/api#12'] }, appliedSeq: 1 },
  { type: 'pack-data-changed', pack: 'acme-reviews', data: { sort: 'newest', pinned: ['acme/api#12'] } },
  { type: 'pack-settings-result', requestId: 'pack-3', ok: true, settings: { manager: 'age', valuesByKey: { FORUM_HOST: 'forum.example' }, secretStateByKey: { FORUM_TOKEN: 'found' }, missingKeys: [] } },
  { type: 'pack-session-send-result', requestId: 'pack-3', ok: false, error: 'No live session s9', appliedSeq: 1 },
  { type: 'pack-source-result', requestId: 'pack-4', ok: true, text: 'Added the pack source example.test-team-packs', error: null, appliedSeq: 1 },
  { type: 'race-status', races: [{ id: 'race-1', spec: { version: 1, title: 'Fix the parser', prompt: 'Fix the parser', repoPath: '/repos/one', contestants: [{ id: 'c1', label: 'Opus high', setup: { agent: 'claude-code', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }], instructions: '' }, home: 'operator' }, { id: 'c2', label: 'Codex', setup: { agent: 'codex', model: null, options: [], instructions: '' }, home: 'clean' }], judges: [{ setup: { agent: 'claude-code', model: null, options: [], instructions: '' } }], check: { program: 'npm', args: ['test'], timeoutSeconds: 600 }, timeLimitMinutes: 30, rounds: 3, reviewCase: null }, startSha: 'a'.repeat(40), baseBranch: 'main', createdAt: 1761740000000, sessionIdByContestant: { c1: 'session-1', c2: 'session-2' }, phase: 'judged', diffStatsByContestant: { c1: { filesChanged: 2, linesAdded: 10, linesRemoved: 3 } }, metricsByContestant: { c1: { elapsedMs: 72000, tokens: 12000, costUSD: 0.04, waits: 0 }, c2: { elapsedMs: null, tokens: null, costUSD: null, waits: 1 } }, finishByContestant: { c1: { status: 'finished', reason: null }, c2: { status: 'did-not-finish', reason: 'asked: Resume spec?' } }, series: { id: 'race-1', round: 2 }, checkByContestant: { c1: { status: 'passed', exitCode: 0, reason: null, durationMs: 1200, outputTail: 'ok\n' }, c2: { status: 'unavailable', exitCode: null, reason: 'npm was not found', durationMs: 5, outputTail: '' } }, judge: null, panel: { verdicts: [{ judge: { agent: 'claude-code', model: null, label: 'claude-code' }, contestants: { c1: { criteria: { correctness: { reason: 'Fixed', pass: true }, completeness: { reason: 'All', pass: true }, scope: { reason: 'Tight', pass: true }, quality: { reason: 'Clean', pass: false } }, tier: 1, notes: 'Add the edge case' } } }], failures: [{ label: 'claude-code claude-opus-5-5', reason: 'ran out of time' }], standing: [{ contestantId: 'c1', rank: 1, criteriaPassed: 3, criteria: { correctness: 'pass', completeness: 'pass', scope: 'pass', quality: 'fail' }, meanTier: 1, summary: 'Fixed' }], firstPlaceAgreement: { agreeing: 1, judges: 1 } }, judgeError: null, recallByContestant: {}, winnerContestantId: 'c1' }] },
  { type: 'race-history', history: { judgedRaces: 2, standings: [{ setupKey: '["claude-code","claude-haiku-5-5",null,"clean",""]', label: 'claude-code claude-haiku-5-5, clean home', races: 2, wins: 1, passRate: { correctness: 1, completeness: 1, scope: 0.5, quality: null }, meanRecall: null, meanCostUSD: 0.04, meanElapsedMs: 60000 }], judges: [{ label: 'claude-code', matched: 1, races: 1 }], past: [] } },
  { type: 'race-start-result', requestId: 'r6', ok: true, error: null, raceId: 'race-1' },
  { type: 'race-judge-result', requestId: 'r7', ok: false, error: 'The judge is already running for this race.' },
  { type: 'race-diff-result', requestId: 'r8', ok: true, error: null, diff: 'diff --git a/x b/x' },
  { type: 'race-pick-winner-result', requestId: 'r9', ok: false, error: 'This race already has a different winner.' },
  { type: 'race-cases-result', requestId: 'r10', ok: true, error: null, cases: [{ key: 'acme-math/pr-7', title: 'Fix add', url: 'https://github.com/acme/math/pull/7', reviewCase: { caseId: 'pr-7', repo: 'acme/math', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), changedFiles: ['add.ts'], references: [{ id: 'r1', text: 'add subtracts', tags: ['logic'], path: 'add.ts', line: 1 }] } }] },
  { type: 'race-mine-cases-result', requestId: 'r11', ok: true, error: null, mined: 3, refused: 27 },
  { type: 'wargames-status', matches: [{ matchId: 'wg-1', rules: 'r5', hasCustomStrategy: false, title: 'Test Match', seed: 4242, createdAtMs: 1761740000000, finishedAtMs: null, status: 'running', tick: 1, maxTicks: 40, phase: 'talk', winnerSeatId: null, winnerModelDisplay: null, eventCount: 2, seats: [{ seatId: 's1', label: 'Seat 1', modelDisplay: 'codex', status: 'acting', villagesHeld: 3, victoryPoints: 0 }] }] },
  { type: 'wargames-history', history: { eloByModel: [{ modelDisplay: 'codex', elo: 1512, matchesPlayed: 1, wins: 1, avgVillages: 12 }], matches: [] } },
  { type: 'wargames-events', matchId: 'wg-1', events: [{ seq: 1, type: 'seating_started' }], reset: false, phaseClock: { remainingMs: 12_000, lengthMs: 20_000 } },
  { type: 'wargames-start-result', requestId: 'w1', ok: true, error: null, matchId: 'wg-1' },
  { type: 'wargames-abort-result', requestId: 'w2', ok: true, error: null },
  { type: 'wargames-watch-result', requestId: 'w3', ok: true, error: null, matchId: 'wg-1' },
  { type: 'codemap-boxes-of-response', id: 's1', requestId: 'b1', ok: true, boardId: 'board-1', boxesBySessionId: { s2: { boxIdByPath: { 'src/payments/card.js': 'm-src-payments' }, fallbackBoxId: 'm-root', changedBoxIds: ['m-src-payments'] } }, areas: [{ repoKey: '0a1b2c3d', repoName: 'shop', repoDir: '/repos/shop', isFolded: false, anchorBoxId: 'm-area', mapError: null, branchAgentId: 'claude-code' }], boxRectById: { 'm-src-payments': { x: 0, y: 440, width: 220, height: 116 } }, boxChoices: [{ boxId: 'm-src-payments', title: 'src/payments', repoName: 'shop' }], isMapFailed: false, error: null },
  { type: 'board-ask-answer-result', requestId: 'b2', ok: false, error: 'That question was already answered.', appliedSeq: 1 },
  { type: 'board-asks-of-result', requestId: 'b3', ok: true, asks: [{ askBoxId: 'ask-1a2b3c4d', ask: { sessionId: 's1', question: 'Reuse the card module?', options: ['Yes', 'No'], askedQuestion: null, alsoAskedBy: [{ sessionId: 's2', question: 'Share the card module?' }], directorAnswer: { text: 'Yes', source: 'memory: card-module' }, meanwhile: null }, askerName: 'Orchestrator', alsoAskedByNames: ['shop tax'], askerSessionIds: ['s1', 's2'], rect: { x: 900, y: 40, width: 360, height: 240 } }] },
  { type: 'branch-spawn-result', id: 's1', requestId: 'b3', ok: true, branchId: 's2', error: null, appliedSeq: 1 },
  { type: 'studio-main-ensure-result', id: 's1', requestId: 'b4', ok: true, mainId: 's3', error: null, appliedSeq: 1 },
  { type: 'codemap-folder-set-result', id: 's1', requestId: 'b5', ok: true, isOpen: true, error: null, appliedSeq: 1 },
  { type: 'director-digest-kept', id: 's1' },
  { type: 'director-digests-result', id: 's1', requestId: 'b6', ok: true, verdictByKey: { 'dir-0pc501t-334': { chatLine: null, digest: 'Checkout totals now add tax', fitsTask: false, misfit: 'It rewrote the mail templates.' } }, progressAnswers: [{ sessionId: 's1', askedAt: 334, question: 'How is it going?', answer: 'Checkout totals are in.' }], error: null },
  { type: 'studio-progress-ask-result', id: 's1', requestId: 'b7', ok: true, isAnswered: true, error: null, appliedSeq: 1 },
  { type: 'studio-guide-result', requestId: 'b8', ok: true, doneSteps: ['talk', 'diff'], error: null, appliedSeq: 1 },
];

test('real server payloads round-trip through every server contract variant', () => {
  assert.deepEqual(new Set(REAL_SERVER_PAYLOADS.map((payload) => payload.type)), schemaTypes(ServerMessage));
  for (const payload of REAL_SERVER_PAYLOADS) {
    const messageClass = SERVER_MESSAGE_CLASS[payload.type as keyof typeof SERVER_MESSAGE_CLASS];
    if (messageClass === 'collection') {
      assert.equal(ServerMessage.safeParse(payload).success, false, `${payload.type}: collection message must reject missing seq`);
      const stamped = { ...payload, seq: 1 };
      const parsed = ServerMessage.safeParse(stamped);
      assert.equal(parsed.success, true, `${payload.type}: ${parsed.error?.issues[0]?.message || 'invalid'}`);
      assert.deepEqual(JSON.parse(JSON.stringify(parsed.data)), stamped, payload.type);
      continue;
    }
    const parsed = ServerMessage.safeParse(payload);
    assert.equal(parsed.success, true, `${payload.type}: ${parsed.error?.issues[0]?.message || 'invalid'}`);
    assert.deepEqual(JSON.parse(JSON.stringify(parsed.data)), payload, payload.type);
  }
});

test('every collection server message requires a positive integer seq and non-collection messages do not declare seq', () => {
  const optionByType = new Map(ServerMessage.options.map((option) => [option.shape.type.value, option]));
  for (const [type, messageClass] of Object.entries(SERVER_MESSAGE_CLASS)) {
    const option = optionByType.get(type as keyof typeof SERVER_MESSAGE_CLASS);
    assert.ok(option, `missing ServerMessage variant for ${type}`);
    const hasSeq = Object.hasOwn(option.shape, 'seq');
    if (messageClass === 'collection') {
      assert.equal(hasSeq, true, `collection message ${type} must declare seq through the shared field set`);
      const seqField = (option.shape as Record<string, z.ZodTypeAny>).seq;
      assert.equal(seqField.safeParse(undefined).success, false, `${type}.seq must be required`);
      assert.equal(seqField.safeParse(0).success, false, `${type}.seq must be positive`);
      assert.equal(seqField.safeParse(1).success, true, `${type}.seq must accept positive integers`);
      continue;
    }
    assert.equal(hasSeq, false, `${messageClass} message ${type} must not declare seq`);
  }
});

test('a manual link resolves against my PRs, and an unlink removes it and blocks auto relink until linked again', () => {
  const session = new Session({ id: 's1', name: 'project', path: '/project' });
  try {
    const knownPrUrl = 'https://github.com/PostHog/glimmervoid/pull/42?from=status';
    const knownPr = MyPr.parse({
      key: 'PostHog/glimmervoid#42', repo: 'PostHog/glimmervoid', number: 42, title: 'PR 42', url: knownPrUrl,
      isDraft: false, state: 'MERGED', createdAt: '', mergedAt: null, updatedAt: '',
      baseRefName: 'main', baseRefOid: 'a'.repeat(40), headRefName: 'feature', isCrossRepository: false, headRefOid: 'b'.repeat(40),
      isInMergeQueue: false, mergeMethod: 'SQUASH', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null,
      checks: { state: null, failing: [], pendingCount: 0 }, unresolvedThreads: 0, threads: [], reviewItems: [], behindBy: null,
      reviewRequests: [], approvals: 0, reviews: [], stage: 'merged',
    });
    const snapshot = myPrsStatus({ ts: NOW, configured: true, viewer: 'octo', prs: [knownPr] });
    const broadcasts: unknown[] = [];
    session.on('pr-links-change', (prLinks) => broadcasts.push(prLinks));
    const server = createControlServer(controlDeps({ projects: [] }, {
      sessions: new Map([['s1', session]]),
      getMyPrsStatus: () => snapshot,
    }));
    const connection = connectControl<ServerPayload>(server);
    const connectedStatus = MyPrsStatus.parse(connection.sent.find((frame) => frame.type === 'my-prs-status'));
    assert.deepEqual(connectedStatus.prs, [{ key: knownPr.key }]);
    assert.equal(connectedStatus.viewer, snapshot.viewer);
    assert.equal(connectedStatus.configured, snapshot.configured);
    assert.equal(snapshot.prs[0].url, knownPrUrl);
    connection.send({ type: 'link-session-pr', id: 's1', key: 'PostHog/glimmervoid#42' });
    connection.send({ type: 'link-session-pr', id: 's1', key: 'PostHog/glimmervoid#7' });
    assert.deepEqual(session.linkedPrs.map((link) => [link.number, link.url, link.source]).sort(), [
      [42, knownPrUrl, 'manual'], [7, 'https://github.com/PostHog/glimmervoid/pull/7', 'manual'],
    ]);
    connection.send({ type: 'unlink-session-pr', id: 's1', key: 'PostHog/glimmervoid#42' });
    assert.deepEqual(session.linkedPrs.map((link) => link.number), [7]);
    session.linkPr({ repo: 'PostHog/glimmervoid', number: 42, url: knownPrUrl, source: 'hook', linkedAt: NOW });
    assert.deepEqual(session.linkedPrs.map((link) => link.number), [7]);
    connection.send({ type: 'link-session-pr', id: 's1', key: 'PostHog/glimmervoid#42' });
    assert.deepEqual(session.linkedPrs.map((link) => link.number).sort(), [42, 7]);
    assert.deepEqual(session._prLinks.unlinkedKeys, []);
    assert.equal(broadcasts.length, 4);
    connection.send({ type: 'link-session-pr', id: 'missing', key: 'PostHog/glimmervoid#42' });
    assert.equal(connection.sent.at(-1)?.type, 'error');
  } finally {
    session.destroy();
  }
});

test('server variants read by the browser validate more than their type name', () => {
  const intentionallyOpaque = new Set(['shutting-down', 'restarting', 'star-hint']);
  for (const option of ServerMessage.options) {
    const type = option.shape.type.value;
    if (intentionallyOpaque.has(type)) continue;
    assert.ok(Object.keys(option.shape).length > 1, type);
  }
});

test('a malformed request receives its typed error reply with the Zod message', () => {
  const server = createControlServer(controlDeps({ projects: [] }));
  const connection = connectControl<ServerPayload>(server);
  connection.sent.length = 0;
  connection.send({
    type: 'request-usage-report',
    requestId: 7,
  });

  assert.equal(connection.sent.length, 1);
  const reply = connection.sent[0];
  assert.equal(reply.type, 'usage-report');
  assert.match(String(reply.error), /string/);
  assert.equal(ServerMessage.safeParse(reply).success, true);
});

test('the control WebSocket server is built with that budget, never a hand-written number', async () => {
  const { createBackendWebSockets } = await import('../server/backend/backend-websockets.ts');
  const sockets = createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor: () => [],
    tokenMatches: () => true,
    getSession: () => null,
    logger: { warn: () => {} },
  });
  const controlOptions: unknown = Reflect.get(sockets.controlWss, 'options');
  const parsed = z.object({ maxPayload: z.number() }).safeParse(controlOptions);
  assert.equal(parsed.success, true);
  assert.equal(parsed.data?.maxPayload, CONTROL_FRAME_MAX_BYTES);
  sockets.controlWss.close();
  sockets.dataWss.close();
});

test('nested open objects retain declared field types and passthrough fields', () => {
  const expected = {
    type: 'usage-sessions',
    seq: 1,
    ts: 1,
    pricingSource: null,
    sessions: [{ id: 'session', tokens: 12, costUSD: 0.5, extra: 'preserved' }],
    extra: 'preserved',
  } satisfies ServerMessageOf<'usage-sessions'>;
  const message = ServerMessage.parse(expected);
  if (message.type !== 'usage-sessions') assert.fail('Expected usage sessions');
  const tokens: number = message.sessions[0]?.tokens ?? 0;
  assert.equal(tokens, 12);
  assert.deepEqual(message, expected);
});
