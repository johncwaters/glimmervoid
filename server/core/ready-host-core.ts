import type { CommitSigningStatus, GitIdentity } from '../../shared/contracts/commit-signing.ts';
import type { HostReady, HostReadyItem, HostReadyRow, HostReadyTag } from '../../shared/contracts/host-ready.ts';
import type { GithubConnection } from '../../shared/contracts/watcher-link.ts';
import { commitSigningSummaryOf } from '../../shared/commit-signing-summary.ts';
import type { CommitSigningSituation } from '../../shared/commit-signing-summary.ts';

type GhAccountProblem = 'expired' | 'network';

interface GhAccount {
  login: string;
  hasRealLogin: boolean;
  host: string;
  active: boolean;
  isSuccess: boolean;
  problem: GhAccountProblem | null;
}

type GhStatus =
  | { kind: 'missing' }
  | { kind: 'signed-in'; accounts: readonly GhAccount[] }
  | { kind: 'wrapped' }
  | { kind: 'signed-out' };

interface HostReadyFacts {
  connectedLogin: string | null;
  connectedAccounts: readonly string[];
  pendingLogin?: string | null;
  githubState: GithubConnection['state'] | null;
  signing: CommitSigningStatus | null;
  ownIdentity: GitIdentity | null;
  gh: GhStatus;
}

const SET_ONCE_CONNECTED_TEXT = 'Set once GitHub is connected.';
const SET_ONCE_RECONNECTED_TEXT = 'Set once GitHub is reconnected.';
const GITHUB_DEFAULT_HOST = 'github.com';
const NETWORK_ERROR_PATTERN = /connection refused|proxyconnect|no such host|i\/o timeout|timed out|dial tcp|network is unreachable|tls:|eof|temporary failure|status 5\d\d|502|503|504/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function classifyGhProblem(errorValue: unknown): GhAccountProblem {
  const message = typeof errorValue === 'string' ? errorValue : '';
  return NETWORK_ERROR_PATTERN.test(message) ? 'network' : 'expired';
}

function parseGhAccountEntry(entry: unknown, fallbackHost: string): GhAccount | null {
  if (!isRecord(entry)) return null;
  const rawLogin = typeof entry.login === 'string' ? entry.login.trim() : '';
  const tokenSource = typeof entry.tokenSource === 'string' ? entry.tokenSource.trim() : '';
  const isSuccess = entry.state === 'success';
  const hasRealLogin = rawLogin !== '';
  const login = hasRealLogin ? rawLogin : tokenSource;
  if (login === '') return null;
  const rawHost = typeof entry.host === 'string' ? entry.host.trim() : '';
  const host = rawHost !== '' ? rawHost : fallbackHost.trim();
  return {
    login,
    hasRealLogin,
    host,
    active: entry.active === true,
    isSuccess,
    problem: isSuccess ? null : classifyGhProblem(entry.error),
  };
}

function parseGhAuthStatusJson(raw: string): readonly GhAccount[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.hosts)) return null;
  const accounts: GhAccount[] = [];
  for (const [hostKey, entries] of Object.entries(parsed.hosts)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const account = parseGhAccountEntry(entry, hostKey);
      if (account !== null) accounts.push(account);
    }
  }
  return accounts.sort((left, right) => Number(right.active) - Number(left.active));
}

function setLaterTextOf(githubState: HostReadyFacts['githubState'], textWithoutGithub: string): string {
  if (githubState === 'unavailable') return textWithoutGithub;
  if (githubState === 'reconnect-needed') return SET_ONCE_RECONNECTED_TEXT;
  return SET_ONCE_CONNECTED_TEXT;
}

function githubRow({ connectedLogin, connectedAccounts, pendingLogin = null, githubState }: HostReadyFacts): HostReadyRow {
  if (connectedLogin !== null) {
    const items: HostReadyItem[] = [
      { primary: connectedLogin, tags: [{ text: 'Connected', tone: 'accent' }] },
    ];
    if (connectedAccounts.length > 0) {
      items.push({ meta: `App installed on ${connectedAccounts.join(', ')}` });
    }
    return { id: 'github', state: 'ready', items, fix: null };
  }
  if (githubState === 'needs-install') {
    const items: HostReadyItem[] = pendingLogin === null
      ? []
      : [{ primary: pendingLogin, tags: [{ text: 'Needs App install', tone: 'warning' }] }];
    return {
      id: 'github',
      state: 'needs-action',
      text: 'Install the Glimmervoid App on the accounts whose repositories agents should reach.',
      items: items.length > 0 ? items : undefined,
      fix: null,
    };
  }
  if (githubState === 'awaiting-code') {
    return { id: 'github', state: 'needs-action', text: 'Waiting for you to approve on GitHub.', fix: null };
  }
  if (githubState === 'unavailable') return { id: 'github', state: 'unavailable', text: 'GitHub connect is not set up on this host.', fix: null };
  if (githubState === 'reconnect-needed') return { id: 'github', state: 'needs-action', text: 'GitHub access ended. Reconnect so agents can push, open pull requests and sign commits as you.', fix: 'connect-github' };
  return { id: 'github', state: 'needs-action', text: 'Not connected. Connecting lets agents push, open pull requests and sign commits as you.', fix: 'connect-github' };
}

function identityRow({ connectedLogin, githubState, signing, ownIdentity }: HostReadyFacts): HostReadyRow {
  if (ownIdentity) {
    return {
      id: 'git-identity',
      state: 'ready',
      items: [{ meta: `${ownIdentity.name} <${ownIdentity.email}>`, tags: [{ text: 'From git config', tone: 'muted' }] }],
      fix: null,
    };
  }
  const githubIdentity = signing?.identity ?? null;
  if (githubIdentity) {
    return {
      id: 'git-identity',
      state: 'ready',
      items: [{ meta: `${githubIdentity.name} <${githubIdentity.email}>`, tags: [{ text: 'From GitHub', tone: 'muted' }] }],
      fix: null,
    };
  }
  if (connectedLogin !== null) return { id: 'git-identity', state: 'needs-action', text: 'No git identity yet, so a session cannot commit. Glimmervoid reads it from GitHub shortly after connecting; you can also set user.name and user.email in git.', fix: null };
  return { id: 'git-identity', state: 'needs-action', text: `No git identity on this host, so a session cannot commit. ${setLaterTextOf(githubState, 'Set user.name and user.email in git.')}`, fix: null };
}

function ghAccountItemOf(account: GhAccount): HostReadyItem {
  const tags: HostReadyTag[] = [];
  if (account.problem === 'network') tags.push({ text: 'Unreachable', tone: 'warning' });
  if (account.problem === 'expired') tags.push({ text: 'Expired', tone: 'warning' });
  if (account.active) tags.push({ text: 'Active', tone: 'neutral' });
  tags.push({ text: 'Host', tone: 'muted' });
  const item: HostReadyItem = {
    primary: account.login,
    muted: !account.active && account.isSuccess,
    tags,
  };
  if (account.host !== '') item.meta = account.host;
  return item;
}

function failingGhAccountsOf(accounts: readonly GhAccount[]): readonly GhAccount[] {
  const activeProblems = accounts.filter((account) => account.active && !account.isSuccess);
  if (activeProblems.length > 0) return activeProblems;
  if (accounts.some((account) => account.isSuccess)) return [];
  return accounts;
}

function ghSignedInWarningOf(accounts: readonly GhAccount[], connectedLogin: string | null): string | null {
  const failing = failingGhAccountsOf(accounts);
  if (failing.length > 0) {
    if (failing.every((account) => account.problem === 'network')) {
      return 'Could not verify gh with GitHub due to a network error. Recheck once online.';
    }
    return 'Signed-in gh credentials need re-authentication. Run gh auth login in a terminal.';
  }
  const activeGithubAccount = accounts.find((account) => account.active && account.hasRealLogin && account.host.toLowerCase() === GITHUB_DEFAULT_HOST);
  if (connectedLogin !== null && activeGithubAccount !== undefined && activeGithubAccount.login.toLowerCase() !== connectedLogin.toLowerCase()) {
    return `Active gh account (${activeGithubAccount.login}) differs from GitHub (${connectedLogin}). Run gh auth switch in a terminal to align them.`;
  }
  return null;
}

function ghSignedInRow(accounts: readonly GhAccount[], connectedLogin: string | null): HostReadyRow {
  if (accounts.length === 0) return { id: 'gh', state: 'ready', text: 'gh is signed in on this host.', fix: null };
  const items = accounts.map(ghAccountItemOf);
  const warning = ghSignedInWarningOf(accounts, connectedLogin);
  if (warning !== null) {
    return { id: 'gh', state: 'needs-action', items, warning, fix: null };
  }
  return { id: 'gh', state: 'ready', items, fix: null };
}

function ghRow({ connectedLogin, githubState, gh }: HostReadyFacts): HostReadyRow {
  if (gh.kind === 'missing') return { id: 'gh', state: 'unavailable', text: 'gh is not installed on this host, so agents cannot use it.', fix: null };
  if (gh.kind === 'signed-in') return ghSignedInRow(gh.accounts, connectedLogin);
  if (gh.kind === 'wrapped') {
    return {
      id: 'gh',
      state: 'ready',
      items: [
        { primary: connectedLogin ?? 'GitHub account', meta: GITHUB_DEFAULT_HOST, tags: [{ text: 'Via App shim', tone: 'accent' }] },
        { meta: 'Host gh is signed out; sessions authenticate through the Glimmervoid App.', muted: true },
      ],
      fix: null,
    };
  }
  if (connectedLogin !== null) return { id: 'gh', state: 'needs-action', text: 'gh is not signed in on this host. Run gh auth login in a terminal here.', fix: null };
  return { id: 'gh', state: 'needs-action', text: `gh is not signed in. ${setLaterTextOf(githubState, 'Run gh auth login in a terminal here.')}`, fix: null };
}

function withProblem(text: string, problem: string | null): string {
  return problem === null ? text : `${text} ${problem}`;
}

const SIGNING_FIX_BY_SITUATION: Readonly<Record<CommitSigningSituation, HostReadyRow['fix']>> = Object.freeze({
  registered: null,
  removed: 'set-up-signing',
  'turns-on-with-github': null,
  'manual-only': null,
  off: 'set-up-signing',
  unregistered: 'register-signing',
});

function signingFixOf(signing: CommitSigningStatus, situation: CommitSigningSituation): HostReadyRow['fix'] {
  if (situation === 'manual-only' && signing.state === 'off') return 'set-up-signing';
  if (situation === 'unregistered' && !signing.canRegister) return null;
  return SIGNING_FIX_BY_SITUATION[situation];
}

function signingRow({ signing }: HostReadyFacts): HostReadyRow {
  if (signing === null) return { id: 'commit-signing', state: 'unavailable', text: 'Commit signing is not available on this host.', fix: null };
  const { situation, text } = commitSigningSummaryOf(signing);
  return { id: 'commit-signing', state: situation === 'registered' ? 'ready' : 'needs-action', text: withProblem(text, signing.problem), fix: signingFixOf(signing, situation) };
}

function hostReadyOf(facts: HostReadyFacts): HostReady {
  return { rows: [githubRow(facts), ghRow(facts), identityRow(facts), signingRow(facts)] };
}

export { hostReadyOf, parseGhAuthStatusJson };
export type { GhStatus };
