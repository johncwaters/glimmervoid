import { createSyncedSignal } from '../ui/store-signal.ts';
import { UPCOMING_STEPS } from './first-run-checklist-core.ts';
import type { FirstRunSteps, NotificationChoice, RepoChoice, StatusTone } from './first-run-checklist-core.ts';

type FirstRunStatus = { tone: StatusTone | null; text: string };

export type FirstRunActions = {
  rescan: () => void;
  answerNotifications: (choice: 'allow' | 'skip') => void;
  chooseRepo: (path: string | null) => void;
  startSession: (prompt: string) => void;
  noteMissingPrompt: () => void;
};

export type FirstRunParts = {
  repoRootsAdder: HTMLElement;
};

export type FirstRunChecklistState = ReturnType<typeof createFirstRunChecklistState>;

export const NO_STATUS: FirstRunStatus = { tone: null, text: '' };

export function createFirstRunChecklistState() {
  return {
    steps: createSyncedSignal<FirstRunSteps>(UPCOMING_STEPS),
    agentListing: createSyncedSignal<unknown>(null),
    agentSummary: createSyncedSignal(''),
    repoRoots: createSyncedSignal<readonly string[]>([]),
    notificationChoice: createSyncedSignal<NotificationChoice>('ask'),
    repoChoices: createSyncedSignal<readonly RepoChoice[]>([]),
    chosenRepoPath: createSyncedSignal<string | null>(null),
    repoQuery: createSyncedSignal(''),
    isRepoAdded: createSyncedSignal(false),
    hostReadyRows: createSyncedSignal<HTMLElement | null>(null),
    chosenAgentId: createSyncedSignal<string | null>(null),
    hasRescanFoundNoAgent: createSyncedSignal(false),
    isLoading: createSyncedSignal(false),
    isAskingNotifications: createSyncedSignal(false),
    isStarting: createSyncedSignal(false),
    ownPrompt: createSyncedSignal(''),
    loadStatus: createSyncedSignal<FirstRunStatus>(NO_STATUS),
    startStatus: createSyncedSignal<FirstRunStatus>(NO_STATUS),
  };
}
