import type { MenuItemTone } from '../ui/popup-menu-core.ts';

interface SessionMenuFacts {
  removeLabel: string;
  isShell: boolean;
  isWorkspace: boolean;
  isChatViewOffered: boolean;
  isChatViewOpen: boolean;
  isQuestionManagerOn: boolean | null;
  hasWakes: boolean;
  canSwitchAccount: boolean;
  canSwitchModel: boolean;
  showsDebugItems: boolean;
  canSnooze: boolean;
  canRestart: boolean;
}

export type SessionMenuAction =
  | 'session-chat-view'
  | 'session-workspace-repos'
  | 'session-wakes'
  | 'session-question-manager'
  | 'session-pull-requests'
  | 'session-switch-account'
  | 'session-change-model'
  | 'session-debug'
  | 'session-trace'
  | 'session-snooze'
  | 'session-restart'
  | 'session-remove';

export interface SessionMenuEntry {
  label: string;
  action: SessionMenuAction;
  tone?: MenuItemTone;
  checked?: boolean;
  opensDialog?: boolean;
  separatorBefore?: boolean;
}

export function sessionMenuEntries(facts: SessionMenuFacts): SessionMenuEntry[] {
  const offered: [boolean, SessionMenuEntry][] = [
    [facts.isChatViewOffered, { label: 'Chat view', action: 'session-chat-view', checked: facts.isChatViewOpen }],
    [facts.isWorkspace, { label: 'Edit repositories', action: 'session-workspace-repos', opensDialog: true }],
    [facts.hasWakes, { label: 'Wakes', action: 'session-wakes', opensDialog: true }],
    [facts.isQuestionManagerOn !== null, { label: 'Question manager', action: 'session-question-manager', checked: facts.isQuestionManagerOn === true }],
    [!facts.isShell, { label: 'Pull requests', action: 'session-pull-requests', opensDialog: true }],
    [facts.canSwitchAccount, { label: 'Switch account', action: 'session-switch-account', opensDialog: true }],
    [facts.canSwitchModel, { label: 'Change model', action: 'session-change-model', opensDialog: true }],
    [facts.showsDebugItems, { label: 'Debug state', action: 'session-debug' }],
    [facts.showsDebugItems, { label: 'Trace', action: 'session-trace' }],
    [facts.canSnooze, { label: 'Snooze', action: 'session-snooze' }],
    [facts.canRestart, { label: 'Restart', action: 'session-restart', tone: 'warning', opensDialog: true }],
    [true, { label: facts.removeLabel, action: 'session-remove', tone: 'danger', separatorBefore: true }],
  ];
  return offered.filter(([isOffered]) => isOffered).map(([, entry]) => entry);
}
