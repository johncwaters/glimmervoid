import type { MenuItemTone } from '../ui/popup-menu-core.ts';

export interface SessionAccountChoice {
  accountId: string | null;
  label: string;
  isCurrent: boolean;
  isSignedOut: boolean;
}

interface SessionMenuFacts {
  removeLabel: string;
  isShell: boolean;
  isWorkspace: boolean;
  hasWakes: boolean;
  accountChoices: readonly SessionAccountChoice[];
  canSwitchModel: boolean;
  showsDebugItems: boolean;
  canSnooze: boolean;
  canRestart: boolean;
}

export type SessionMenuAction =
  | 'session-workspace-repos'
  | 'session-wakes'
  | 'session-pull-requests'
  | 'session-use-account'
  | 'session-change-model'
  | 'session-debug'
  | 'session-trace'
  | 'session-snooze'
  | 'session-restart'
  | 'session-remove';

export interface SessionMenuEntry {
  key: string;
  label: string;
  action: SessionMenuAction;
  tone?: MenuItemTone;
  opensDialog?: boolean;
  separatorBefore?: boolean;
  checked?: boolean;
  isRadio?: boolean;
  accountId?: string | null;
}

type UnkeyedEntry = Omit<SessionMenuEntry, 'key'>;

function offeredEntries(offered: readonly [boolean, UnkeyedEntry][]): SessionMenuEntry[] {
  return offered.filter(([isOffered]) => isOffered).map(([, entry]) => ({ key: entry.action, ...entry }));
}

function accountEntries(choices: readonly SessionAccountChoice[]): SessionMenuEntry[] {
  return choices.map((choice, index) => ({
    key: `session-use-account:${choice.accountId ?? ''}`,
    label: choice.isSignedOut ? `Use ${choice.label} (signed out)` : `Use ${choice.label}`,
    action: 'session-use-account',
    checked: choice.isCurrent,
    isRadio: true,
    accountId: choice.accountId,
    separatorBefore: index === 0,
  }));
}

export function sessionMenuEntries(facts: SessionMenuFacts): SessionMenuEntry[] {
  const before = offeredEntries([
    [facts.isWorkspace, { label: 'Edit repositories', action: 'session-workspace-repos', opensDialog: true }],
    [facts.hasWakes, { label: 'Wakes', action: 'session-wakes', opensDialog: true }],
    [!facts.isShell, { label: 'Pull requests', action: 'session-pull-requests', opensDialog: true }],
  ]);
  const accounts = accountEntries(facts.accountChoices);
  const after = offeredEntries([
    [facts.canSwitchModel, { label: 'Change model', action: 'session-change-model', opensDialog: true }],
    [facts.showsDebugItems, { label: 'Debug state', action: 'session-debug' }],
    [facts.showsDebugItems, { label: 'Trace', action: 'session-trace' }],
    [facts.canSnooze, { label: 'Snooze', action: 'session-snooze' }],
    [facts.canRestart, { label: 'Restart', action: 'session-restart', tone: 'warning', opensDialog: true }],
    [true, { label: facts.removeLabel, action: 'session-remove', tone: 'danger', separatorBefore: true }],
  ]);
  if (accounts.length > 0) after[0] = { ...after[0], separatorBefore: true };
  return [...before, ...accounts, ...after];
}
