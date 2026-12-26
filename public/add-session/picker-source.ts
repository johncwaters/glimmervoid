import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { ApprovedPackLauncher } from '#shared/contracts/control/pack-messages.ts';
import { nextSuggestedName } from '#shared/session-naming.ts';
import { STATES } from '#shared/states.ts';
import type { LiveSession } from '../add-session-core.ts';
import { agentAccountsOf, onAgentAccountsChanged, refreshAgentAccounts } from '../agent-logins.ts';
import { needsAttention } from '../attention-core.ts';
import { onMachineOpened } from '../machines/machine-connections.ts';
import { holdMachine } from '../machines/machine-sessions.ts';
import { requestGithubRepos } from '../onboarding/clone-jobs.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { sessionCardsOf } from '../session-card/card-registry.ts';
import addSessionAction, { listAddSessionAgents, listAgentAccounts, listStartPicks, requestAddSessionSettings, scanRepoRoots } from '../state/actions/add-session.ts';
import openIssueSessionAction from '../state/actions/open-issue-session.ts';
import packLaunchAction from '../state/actions/pack-launch.ts';
import { packsSnapshot } from '../state/collections/packs.ts';
import type { AddSessionRequestPayload, GithubRepo } from './add-session-picker-core.ts';

interface AccountsSource {
  accountsOf: (agentId: string) => AgentAccountStatus[];
  followAccounts: (listener: () => void) => () => void;
  refreshAccounts: () => void;
}

interface AgentScanFollower {
  isWanted: () => boolean;
  onListed: (reply: ServerMessage) => void;
}

export interface PickerSource extends AccountsSource {
  isHome: boolean;
  hold: () => () => void;
  followRecovery: (reload: () => void) => () => void;
  scanProjects: () => Promise<ServerMessage>;
  listAgents: () => Promise<ServerMessage>;
  followAgentScan: (firstReply: ServerMessage, scan: AgentScanFollower) => Promise<void>;
  loadSettings: () => Promise<ServerMessage>;
  listStartPicks: () => Promise<ServerMessage>;
  listGithubRepos: () => Promise<readonly GithubRepo[] | null>;
  launchers: () => readonly ApprovedPackLauncher[];
  liveSessions: () => LiveSession[];
  suggestName: (baseName: string | null | undefined) => string;
  start: (request: AddSessionRequestPayload) => ReturnType<typeof addSessionAction>;
}

const START_BY_REQUEST_TYPE: Record<
  AddSessionRequestPayload['requestType'],
  (request: AddSessionRequestPayload, server: ServerKey) => ReturnType<typeof addSessionAction>
> = {
  'add-session': ({ message, timeoutMs }, server) => addSessionAction({ ...(message as { name: string; path: string }), timeoutMs, server }),
  'pack-launch': ({ message, timeoutMs }) => packLaunchAction({ ...(message as { pack: string; launcherId: string }), timeoutMs }),
  'open-issue-session': ({ message, timeoutMs }, server) => openIssueSessionAction({ ...(message as { path: string; issueNumber: number }), timeoutMs, server }),
};

type ListRequests = ReturnType<typeof createListRequests>;

const AGENT_SCAN_ASK_INTERVAL_MS = 1_500;
const MAX_AGENT_SCAN_ASKS = 20;

const HOME_ACCOUNTS: AccountsSource = { accountsOf: agentAccountsOf, followAccounts: onAgentAccountsChanged, refreshAccounts: refreshAgentAccounts };

function createMachineAccounts(machineId: string, track: ListRequests['track']): AccountsSource {
  const listeners = new Set<() => void>();
  let accounts: readonly AgentAccountStatus[] = [];
  return {
    accountsOf: (agentId) => accounts.filter((account) => account.agent === agentId),
    followAccounts(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refreshAccounts() {
      track(listAgentAccounts(machineId)).then((reply) => {
        if (reply.type !== 'agent-accounts') return;
        accounts = reply.accounts;
        for (const listener of [...listeners]) listener();
      }, (reason: unknown) => { console.warn(`[add-session] ${machineId} did not list its accounts`, reason); });
    },
  };
}

function createListRequests(server: ServerKey) {
  let hasFailedList = false;
  return {
    async track<Listed>(listing: Promise<Listed>): Promise<Listed> {
      try {
        return await listing;
      } catch (error) {
        hasFailedList = true;
        throw error;
      }
    },
    followRecovery: (reload: () => void) => onMachineOpened((machineId) => {
      if (machineId !== server || !hasFailedList) return;
      hasFailedList = false;
      reload();
    }),
  };
}

async function followMachineAgentScan(listAgents: () => Promise<ServerMessage>, firstReply: ServerMessage, { isWanted, onListed }: AgentScanFollower): Promise<void> {
  let isScanning = firstReply.type === 'agents-listed' && firstReply.scanning === true;
  for (let askCount = 0; askCount < MAX_AGENT_SCAN_ASKS && isScanning; askCount += 1) {
    await new Promise((resolve) => { setTimeout(resolve, AGENT_SCAN_ASK_INTERVAL_MS); });
    if (!isWanted()) return;
    const reply = await listAgents().catch((reason: unknown) => {
      console.warn('[add-session] a machine still looking for its agents did not answer', reason);
      return null;
    });
    if (!isWanted()) return;
    if (reply === null) continue;
    onListed(reply);
    isScanning = reply.type === 'agents-listed' && reply.scanning === true;
  }
}

async function listHomeGithubRepos(): Promise<readonly GithubRepo[] | null> {
  const listing = await requestGithubRepos();
  return listing.kind === 'listed' ? listing.repos : null;
}

function liveSessionsOf(server: ServerKey): LiveSession[] {
  return sessionCardsOf(server).map(([, ui]) => ({
    path: ui.path,
    isRunning: ui.currentState === STATES.RUNNING,
    isWaiting: needsAttention({ state: ui.currentState, unseenOutcome: ui.unseenOutcome }),
  }));
}

export function createPickerSource(server: ServerKey): PickerSource {
  const isHome = server === HOME_SERVER;
  const { track, followRecovery } = createListRequests(server);
  const listAgents = () => track(listAddSessionAgents(server));
  return {
    ...(isHome ? HOME_ACCOUNTS : createMachineAccounts(server, track)),
    isHome,
    hold: () => (isHome ? () => {} : holdMachine(server)),
    followRecovery: (reload) => (isHome ? () => {} : followRecovery(reload)),
    scanProjects: () => track(scanRepoRoots(server)),
    listAgents,
    followAgentScan: (firstReply, scan) => (isHome ? Promise.resolve() : followMachineAgentScan(listAgents, firstReply, scan)),
    loadSettings: () => track(requestAddSessionSettings(server)),
    listStartPicks: () => track(listStartPicks(server)),
    listGithubRepos: () => (isHome ? listHomeGithubRepos() : Promise.resolve(null)),
    launchers: () => (isHome ? packsSnapshot()?.launchers ?? [] : []),
    liveSessions: () => liveSessionsOf(server),
    suggestName: (baseName) => nextSuggestedName(baseName ?? '', sessionCardsOf(server).map(([, ui]) => ui.card.dataset.session ?? '')),
    start: (request) => START_BY_REQUEST_TYPE[request.requestType](request, server),
  };
}
