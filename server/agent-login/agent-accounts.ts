import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCommandSafely } from '../child-process-safe.ts';
import { accountHomeRefusal, launchInHome } from './account-home.ts';
import type { AccountHome, CommandLaunch } from './account-home.ts';
import { createAgentConnect } from './agent-connect.ts';
import { ADDED_ACCOUNT_RECIPES, CONNECT_RECIPES, readAccountIdentity } from './core/agent-connect-core.ts';
import type { AccountIdentity } from './core/agent-connect-core.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import { AgentAccount, clashingLabelOf, DEFAULT_LOCAL_ACCOUNT_LABEL, defaultAccountLabelOf, isEmailShapedLabel, LANE_ACCOUNT_AGENT_ID, LaneAccountLane, shownLocalAccountLabelOf } from '../../shared/contracts/agent-accounts.ts';
import type { AgentAccountLogin, AgentAccountStatus, LaneAccounts } from '../../shared/contracts/agent-accounts.ts';
import { ConnectableAgent, SignInAgent } from '../../shared/contracts/control-messages.ts';
import type { AgentLoginStatus } from '../../shared/contracts/control-messages.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';

const STATUS_TIMEOUT_MS = 20_000;
const STATUS_OUTPUT_LIMIT_BYTES = 256 * 1024;

interface AddedAccount extends AccountHome {
  id: string;
  isNew: boolean;
}

interface PendingSignIn {
  agent: SignInAgent;
  account: AddedAccount | null;
  connect: ReturnType<typeof createAgentConnect>;
  login: AgentAccountLogin;
}

interface AgentAccountsOptions {
  accountsRoot: string;
  configStore: Pick<ConfigStore, 'config' | 'save'>;
  launchFor: (agent: SignInAgent, agentArgs: string[]) => CommandLaunch | null;
  liveSessionNamesUsing: (accountId: string) => string[];
  onConfigSaved: (config: GlimmervoidConfig) => void;
  onChange: (accounts: AgentAccountStatus[]) => void;
}

type AccountReply = { ok: true; accountId?: string } | { ok: false; error: string };

const ACCOUNT_AGENTS: readonly ConnectableAgent[] = ConnectableAgent.options;
const SIGN_IN_AGENTS: readonly SignInAgent[] = SignInAgent.options;

const MAX_ACCOUNT_LABEL_LENGTH = 60;

function loginOf(state: AgentAccountLogin['state'], reason: string | null = null): AgentAccountLogin {
  return { state, verificationUrl: null, userCode: null, needsPastedCode: false, reason };
}

function loginFor(identity: AccountIdentity | null): AgentAccountLogin {
  if (identity === null) return loginOf('signed-out', 'Checking the sign-in.');
  if (!identity.isChecked) return loginOf('unchecked', identity.detail ?? 'Could not check the sign-in.');
  if (identity.problem !== undefined) return loginOf('failed', identity.problem);
  return loginOf(identity.isSignedIn ? 'signed-in' : 'signed-out');
}

function accountLoginFrom(login: AgentLoginStatus): AgentAccountLogin {
  return { state: login.state, verificationUrl: login.verificationUrl, userCode: login.userCode, needsPastedCode: login.needsPastedCode, reason: login.reason };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function deleteFolder(folder: string): Promise<void> {
  return fs.rm(folder, { recursive: true, force: true }).catch(() => {});
}

function accountAgentOf(account: AgentAccount | undefined): ConnectableAgent | undefined {
  return ACCOUNT_AGENTS.find((candidate) => candidate === account?.agent);
}

function identityKey(agent: string, accountId: string | null): string {
  return `${agent}\u0000${accountId ?? ''}`;
}

function keyOf({ agent, account }: Pick<PendingSignIn, 'agent' | 'account'>): string {
  return identityKey(agent, account?.id ?? null);
}

function withoutLanesOn(laneAccounts: LaneAccounts, accountId: string): LaneAccounts {
  return Object.fromEntries(Object.entries(laneAccounts).filter(([, laneAccountId]) => laneAccountId !== accountId));
}

async function isFolderPresent(folder: string): Promise<boolean> {
  return fs.stat(folder).then((stats) => stats.isDirectory(), () => false);
}

function createAgentAccounts({ accountsRoot, configStore, launchFor, liveSessionNamesUsing, onConfigSaved, onChange }: AgentAccountsOptions) {
  const identityByKey = new Map<string, AccountIdentity>();
  const pendingByKey = new Map<string, PendingSignIn>();
  const stopProbes = new AbortController();

  function configuredAccounts(): AgentAccount[] {
    return configStore.config.agentAccounts ?? [];
  }

  function isStillPending(pending: PendingSignIn): boolean {
    return pendingByKey.get(keyOf(pending)) === pending;
  }

  function defaultAccountIdOf(agent: SignInAgent): string | null {
    const defaultId = configStore.config.agentAccountDefaults?.[agent] ?? null;
    return configuredAccounts().some((account) => account.id === defaultId && account.agent === agent) ? defaultId : null;
  }

  function lanesPinnedTo(agent: string, accountId: string | null): LaneAccountLane[] {
    if (agent !== LANE_ACCOUNT_AGENT_ID) return [];
    const laneAccounts = configStore.config.laneAccounts ?? {};
    return LaneAccountLane.options.filter((lane) => laneAccounts[lane] === accountId);
  }

  function localAccountLabelOf(agent: string): string {
    return shownLocalAccountLabelOf(configStore.config.agentLocalAccountLabels, agent);
  }

  function shownLabelsOf(agent: string): string[] {
    return [localAccountLabelOf(agent), ...configuredAccounts().filter((account) => account.agent === agent).map((account) => account.label)];
  }

  function labelClashRefusal(agent: string, renamedAccountId: string | null, candidateLabel: string): AccountReply | null {
    const otherAddedLabels = configuredAccounts().filter((account) => account.agent === agent && account.id !== renamedAccountId).map((account) => account.label);
    const otherShownLabels = renamedAccountId === null ? otherAddedLabels : [localAccountLabelOf(agent), ...otherAddedLabels];
    const clashingLabel = clashingLabelOf(candidateLabel, otherShownLabels);
    if (clashingLabel === undefined) return null;
    return { ok: false, error: `${clashingLabel} already has that name. Pick another.` };
  }

  function statusOf(agent: SignInAgent, account: AgentAccount | null): AgentAccountStatus {
    const lanes = lanesPinnedTo(agent, account?.id ?? null);
    const isDefault = defaultAccountIdOf(agent) === (account?.id ?? null);
    const key = identityKey(agent, account?.id ?? null);
    const identity = identityByKey.get(key) ?? null;
    const login = pendingByKey.get(key)?.login ?? loginFor(identity);
    if (account === null) {
      return { accountId: null, agent, label: localAccountLabelOf(agent), plan: identity?.plan ?? null, detail: identity?.detail ?? null, login, usedBy: [], isPending: false, isDefault, lanes };
    }
    return { accountId: account.id, agent, label: account.label, plan: identity?.plan ?? null, detail: identity?.detail ?? null, login, usedBy: liveSessionNamesUsing(account.id), isPending: false, isDefault, lanes };
  }

  function hasMachineRow(agent: SignInAgent): boolean {
    const key = identityKey(agent, null);
    return ACCOUNT_AGENTS.some((candidate) => candidate === agent) || pendingByKey.has(key) || identityByKey.get(key)?.isChecked === true;
  }

  function uncheckedAgentStatuses(listedMachineAgents: readonly string[]): AgentAccountStatus[] {
    const accounts = configuredAccounts().filter((account) => !ACCOUNT_AGENTS.some((agent) => agent === account.agent));
    const agents = [...new Set(accounts.map((account) => account.agent))];
    return agents.flatMap((agent) => {
      const defaultId = configStore.config.agentAccountDefaults?.[agent] ?? null;
      const agentAccounts = accounts.filter((account) => account.agent === agent);
      const isMachineDefault = !agentAccounts.some((account) => account.id === defaultId);
      const machineRow: AgentAccountStatus = { accountId: null, agent, label: localAccountLabelOf(agent), plan: null, detail: null, login: loginOf('unchecked'), usedBy: [], isPending: false, isDefault: isMachineDefault, lanes: [] };
      return [...(listedMachineAgents.includes(agent) ? [] : [machineRow]), ...agentAccounts.map((account) => ({ accountId: account.id, agent, label: account.label, plan: null, detail: null, login: loginOf('unchecked'), usedBy: liveSessionNamesUsing(account.id), isPending: false, isDefault: account.id === defaultId, lanes: [] }))];
    });
  }

  function list(): AgentAccountStatus[] {
    const statuses: AgentAccountStatus[] = [];
    const machineAgents = SIGN_IN_AGENTS.filter(hasMachineRow);
    for (const agent of machineAgents) {
      statuses.push(statusOf(agent, null));
    }
    for (const agent of ACCOUNT_AGENTS) {
      for (const account of configuredAccounts().filter((candidate) => candidate.agent === agent)) statuses.push(statusOf(agent, account));
      for (const { account, login } of pendingByKey.values()) {
        if (account?.agent !== agent || !account.isNew) continue;
        statuses.push({ accountId: account.id, agent, label: `New ${CONNECT_RECIPES[agent].displayName} account`, plan: null, detail: null, login, usedBy: [], isPending: true, isDefault: false, lanes: [] });
      }
    }
    statuses.push(...uncheckedAgentStatuses(machineAgents));
    return statuses;
  }

  function announce(): void {
    onChange(list());
  }

  async function readIdentity(agent: SignInAgent, home: AccountHome | null): Promise<AccountIdentity> {
    const recipe = CONNECT_RECIPES[agent];
    const launch = launchInHome(launchFor(agent, recipe.statusArgs), home);
    if (launch === null) return { isChecked: false, isSignedIn: false, plan: null, detail: `The ${recipe.displayName} command could not be found on this machine.` };
    const outcome = await runCommandSafely(launch.file, launch.args, { cwd: home?.folder ?? accountsRoot, env: launch.env, timeoutMs: STATUS_TIMEOUT_MS, maxBufferBytes: STATUS_OUTPUT_LIMIT_BYTES, signal: stopProbes.signal });
    return readAccountIdentity(agent, outcome.stdout, outcome.exitCode);
  }

  async function refresh(): Promise<AgentAccountStatus[]> {
    await fs.mkdir(accountsRoot, { recursive: true, mode: 0o700 }).catch(() => {});
    const checks = [
      ...SIGN_IN_AGENTS.map((agent) => ({ agent, accountId: null, home: null })),
      ...ACCOUNT_AGENTS.flatMap((agent) => configuredAccounts().filter((account) => account.agent === agent).map(({ id, folder }) => ({ agent, accountId: id, home: { agent, folder } }))),
    ];
    await Promise.all(checks.map(async ({ agent, accountId, home }) => {
      const identity = await readIdentity(agent, home);
      if (stopProbes.signal.aborted) return;
      const key = identityKey(agent, accountId);
      identityByKey.set(key, identity);
      if (identity.isSignedIn && pendingByKey.get(key)?.login.state === 'failed') pendingByKey.delete(key);
    }));
    if (stopProbes.signal.aborted) return list();
    announce();
    return list();
  }

  async function dropPending(pending: PendingSignIn): Promise<void> {
    if (!isStillPending(pending)) return;
    pendingByKey.delete(keyOf(pending));
    pending.connect.stop();
    if (pending.account?.isNew) await deleteFolder(pending.account.folder);
    announce();
  }

  function failPending(pending: PendingSignIn, reason: string): void {
    pending.login = loginOf('failed', reason);
    announce();
  }

  function saveNewAccount({ id, agent, folder }: AddedAccount): boolean {
    const account: AgentAccount = { id, agent, label: defaultAccountLabelOf(CONNECT_RECIPES[agent].displayName, shownLabelsOf(agent)), folder };
    const freshConfig = configStore.save((config) => {
      config.agentAccounts = [...(config.agentAccounts ?? []), account];
    });
    if (freshConfig) onConfigSaved(freshConfig);
    return Boolean(freshConfig);
  }

  async function keepPending(pending: PendingSignIn): Promise<void> {
    if (!isStillPending(pending)) return;
    const { agent, account } = pending;
    const identity = await readIdentity(agent, account);
    if (!isStillPending(pending)) return;
    if (!identity.isSignedIn) {
      failPending(pending, `${CONNECT_RECIPES[agent].displayName} finished signing in but ${account === null ? 'still reads as signed out. Try again.' : 'the new account reads as signed out. Stop and add it again.'}`);
      return;
    }
    if (account?.isNew && !saveNewAccount(account)) {
      failPending(pending, 'The new account signed in, but config.json could not be written. Stop and add it again.');
      return;
    }
    pendingByKey.delete(keyOf(pending));
    if (account === null || configuredAccounts().some(({ id }) => id === account.id)) identityByKey.set(keyOf(pending), identity);
    announce();
  }

  function followPending(pending: PendingSignIn, login: AgentLoginStatus | undefined): void {
    if (!login || !isStillPending(pending)) return;
    if (login.state === 'signed-in') {
      void keepPending(pending);
      return;
    }
    if (login.state === 'signed-out') {
      void dropPending(pending);
      return;
    }
    pending.login = accountLoginFrom(login);
    announce();
  }

  async function startSignIn(agent: SignInAgent, account: AddedAccount | null): Promise<AccountReply> {
    const refusal = account === null ? getAdapter(agent)?.installProblem?.(CONNECT_RECIPES[agent].oldestVersion) ?? null : await accountHomeRefusal(account);
    if (refusal !== null) return { ok: false, error: refusal };
    const accepted: AccountReply = account === null ? { ok: true } : { ok: true, accountId: account.id };
    if (pendingByKey.has(identityKey(agent, account?.id ?? null))) return accepted;
    const pending: PendingSignIn = {
      agent,
      account,
      login: loginOf('connecting'),
      connect: createAgentConnect({
        agents: [agent],
        workingFolder: account?.folder ?? accountsRoot,
        loginSource: async () => ((await readIdentity(agent, account)).isSignedIn ? 'glimmervoid' : null),
        launchFor: (_agent, loginArgs) => launchInHome(launchFor(agent, loginArgs), account),
        onChange: (logins) => followPending(pending, logins[0]),
      }),
    };
    pendingByKey.set(keyOf(pending), pending);
    const started = pending.connect.start(agent);
    if (!started.ok) {
      await dropPending(pending);
      return started;
    }
    announce();
    return accepted;
  }

  async function add(agent: ConnectableAgent): Promise<AccountReply> {
    const id = `${agent === 'claude-code' ? 'claude' : agent}-${crypto.randomBytes(3).toString('hex')}`;
    const folder = path.join(accountsRoot, id);
    try {
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      return { ok: false, error: `Could not create ${folder}: ${error instanceof Error ? error.message : String(error)}` };
    }
    const started = await startSignIn(agent, { id, agent, folder, isNew: true });
    if (!started.ok) await deleteFolder(folder);
    return started;
  }

  async function signIn(agent: SignInAgent, accountId: string | null): Promise<AccountReply> {
    const pending = pendingByKey.get(identityKey(agent, accountId));
    if (pending?.login.state === 'connecting') return accountId === null ? { ok: true } : { ok: true, accountId };
    if (pending) await dropPending(pending);
    if (pending?.account?.isNew) return { ok: false, error: 'That sign-in was stopped. Add the account again.' };
    if (accountId === null) return startSignIn(agent, null);
    const account = configuredAccounts().find((candidate) => candidate.id === accountId && candidate.agent === agent);
    const accountAgent = accountAgentOf(account);
    if (!account || !accountAgent) return { ok: false, error: 'That account is not in config.json.' };
    return startSignIn(accountAgent, { id: account.id, agent: accountAgent, folder: account.folder, isNew: false });
  }

  async function cancel(agent: SignInAgent, accountId: string | null): Promise<AccountReply> {
    const pending = pendingByKey.get(identityKey(agent, accountId));
    if (!pending) return { ok: true };
    if (pending.login.state === 'connecting') {
      pending.connect.cancel(agent);
      return { ok: true };
    }
    await dropPending(pending);
    return { ok: true };
  }

  function submitCode(agent: SignInAgent, accountId: string | null, code: string): AccountReply {
    const pending = pendingByKey.get(identityKey(agent, accountId));
    if (!pending) return { ok: false, error: 'That account is not waiting for a code.' };
    return pending.connect.submitCode(agent, code);
  }

  async function signOut(agent: ConnectableAgent, account: AgentAccount): Promise<string | null> {
    if (!(await isFolderPresent(account.folder))) return null;
    const { displayName } = CONNECT_RECIPES[agent];
    const launch = launchInHome(launchFor(agent, ADDED_ACCOUNT_RECIPES[agent].logoutArgs), { agent, folder: account.folder });
    if (launch === null) return `The ${displayName} command could not be found, so ${account.label} cannot be signed out.`;
    const outcome = await runCommandSafely(launch.file, launch.args, { cwd: account.folder, env: launch.env, timeoutMs: STATUS_TIMEOUT_MS, maxBufferBytes: STATUS_OUTPUT_LIMIT_BYTES });
    if (outcome.ok) return null;
    return `${displayName} could not sign ${account.label} out: ${outcome.stderr.trim() || `exit code ${outcome.exitCode}`}`;
  }

  function inUseRefusal(account: AgentAccount): string | null {
    const usedBy = liveSessionNamesUsing(account.id);
    if (usedBy.length === 0) return null;
    return `${account.label} is in use by ${usedBy.join(', ')}. Switch those sessions to another account or close them first.`;
  }

  async function remove(accountId: string): Promise<AccountReply> {
    const pending = [...pendingByKey.values()].find((candidate) => candidate.account?.id === accountId);
    const account = configuredAccounts().find((candidate) => candidate.id === accountId);
    if (!account && pending) {
      await dropPending(pending);
      return { ok: true };
    }
    if (!account) return { ok: false, error: 'That account is not in config.json.' };
    const firstRefusal = inUseRefusal(account);
    if (firstRefusal !== null) return { ok: false, error: firstRefusal };
    if (pending) await dropPending(pending);
    const agent = accountAgentOf(account);
    const isOwnedFolder = isInside(accountsRoot, account.folder);
    const signOutRefusal = agent && isOwnedFolder ? await signOut(agent, account) : null;
    if (signOutRefusal !== null) return { ok: false, error: signOutRefusal };
    const lateRefusal = inUseRefusal(account);
    if (lateRefusal !== null) return { ok: false, error: lateRefusal };
    const freshConfig = configStore.save((config) => {
      config.agentAccounts = (config.agentAccounts ?? []).filter((candidate) => candidate.id !== accountId);
      if (config.agentAccounts.length === 0) delete config.agentAccounts;
      if (config.agentAccountDefaults?.[account.agent] === accountId) delete config.agentAccountDefaults[account.agent];
      if (config.agentAccountDefaults && Object.keys(config.agentAccountDefaults).length === 0) delete config.agentAccountDefaults;
      config.laneAccounts = withoutLanesOn(config.laneAccounts ?? {}, accountId);
      if (Object.keys(config.laneAccounts).length === 0) delete config.laneAccounts;
    });
    if (!freshConfig) return { ok: false, error: 'Could not write config.json' };
    if (isOwnedFolder) await deleteFolder(account.folder);
    identityByKey.delete(identityKey(account.agent, accountId));
    onConfigSaved(freshConfig);
    announce();
    return { ok: true };
  }

  function setDefault(agent: string, accountId: string | null): AccountReply {
    const accountAgent = ACCOUNT_AGENTS.find((candidate) => candidate === agent);
    if (!accountAgent) return { ok: false, error: `${agent} cannot hold an added account yet.` };
    const account = accountId === null ? null : configuredAccounts().find((candidate) => candidate.id === accountId && candidate.agent === agent);
    if (account === undefined) return { ok: false, error: 'That account is not in config.json.' };
    const freshConfig = configStore.save((config) => {
      const defaults = { ...(config.agentAccountDefaults ?? {}) };
      delete defaults[accountAgent];
      if (account !== null) defaults[accountAgent] = account.id;
      config.agentAccountDefaults = defaults;
      if (Object.keys(defaults).length === 0) delete config.agentAccountDefaults;
    });
    if (!freshConfig) return { ok: false, error: 'Could not write config.json' };
    onConfigSaved(freshConfig);
    announce();
    return { ok: true };
  }

  function setLaneAccount(lane: LaneAccountLane, choice: { followsDefault: true } | { followsDefault: false; accountId: string | null }): AccountReply {
    const account = choice.followsDefault || choice.accountId === null ? null : configuredAccounts().find((candidate) => candidate.id === choice.accountId && candidate.agent === LANE_ACCOUNT_AGENT_ID);
    if (account === undefined) return { ok: false, error: 'That account is not a Claude Code account in config.json.' };
    const freshConfig = configStore.save((config) => {
      const laneAccounts = { ...(config.laneAccounts ?? {}) };
      delete laneAccounts[lane];
      if (!choice.followsDefault) laneAccounts[lane] = account?.id ?? null;
      config.laneAccounts = laneAccounts;
      if (Object.keys(laneAccounts).length === 0) delete config.laneAccounts;
    });
    if (!freshConfig) return { ok: false, error: 'Could not write config.json' };
    onConfigSaved(freshConfig);
    announce();
    return { ok: true };
  }

  function renameLocalAccount(agent: string | undefined, label: string): AccountReply {
    const isKnownAgent = agent !== undefined && (ACCOUNT_AGENTS.some((candidate) => candidate === agent) || configuredAccounts().some((account) => account.agent === agent));
    if (!isKnownAgent) return { ok: false, error: 'That agent has no local account to rename.' };
    const clashRefusal = labelClashRefusal(agent, null, label);
    if (clashRefusal) return clashRefusal;
    const freshConfig = configStore.save((config) => {
      const labels = { ...(config.agentLocalAccountLabels ?? {}) };
      if (label === DEFAULT_LOCAL_ACCOUNT_LABEL) delete labels[agent];
      if (label !== DEFAULT_LOCAL_ACCOUNT_LABEL) labels[agent] = label;
      config.agentLocalAccountLabels = labels;
      if (Object.keys(labels).length === 0) delete config.agentLocalAccountLabels;
    });
    if (!freshConfig) return { ok: false, error: 'Could not write config.json' };
    onConfigSaved(freshConfig);
    announce();
    return { ok: true };
  }

  function rename(accountId: string | null, label: string, agent?: string): AccountReply {
    const parsedLabel = AgentAccount.shape.label.safeParse(label.trim());
    if (!parsedLabel.success) return { ok: false, error: `Enter a name of 1 to ${MAX_ACCOUNT_LABEL_LENGTH} characters.` };
    if (isEmailShapedLabel(parsedLabel.data)) return { ok: false, error: 'Enter a name that is not an email address.' };
    if (accountId === null) return renameLocalAccount(agent, parsedLabel.data);
    const renamedAccount = configuredAccounts().find((account) => account.id === accountId);
    if (!renamedAccount) return { ok: false, error: 'That account is not in config.json.' };
    const clashRefusal = labelClashRefusal(renamedAccount.agent, accountId, parsedLabel.data);
    if (clashRefusal) return clashRefusal;
    const freshConfig = configStore.save((config) => {
      config.agentAccounts = (config.agentAccounts ?? []).map((account) => (account.id === accountId ? { ...account, label: parsedLabel.data } : account));
    });
    if (!freshConfig) return { ok: false, error: 'Could not write config.json' };
    onConfigSaved(freshConfig);
    announce();
    return { ok: true };
  }

  async function signInRefusal(agent: string, accountId: string | null): Promise<{ error: string; needsSignIn: boolean } | null> {
    const accountAgent = ACCOUNT_AGENTS.find((candidate) => candidate === agent);
    if (!accountAgent) return null;
    const account = accountId === null ? null : configuredAccounts().find((candidate) => candidate.id === accountId && candidate.agent === agent);
    if (account === undefined) return { error: 'That account is not in config.json.', needsSignIn: false };
    const identity = await readIdentity(accountAgent, account === null ? null : { agent: accountAgent, folder: account.folder });
    const label = account?.label ?? localAccountLabelOf(accountAgent);
    if (!identity.isChecked) return { error: `Could not check whether ${label} is signed in${identity.detail ? `: ${identity.detail}` : '.'} Try again.`, needsSignIn: false };
    identityByKey.set(identityKey(accountAgent, account?.id ?? null), identity);
    announce();
    if (identity.isSignedIn) return null;
    return { error: `${label} is signed out. Sign in to it in Settings > Accounts, then switch again.`, needsSignIn: true };
  }

  function stop(): void {
    stopProbes.abort();
    for (const pending of pendingByKey.values()) pending.connect.stop();
  }

  return { add, cancel, list, refresh, remove, rename, setDefault, setLaneAccount, signIn, signInRefusal, stop, submitCode };
}

type AgentAccounts = ReturnType<typeof createAgentAccounts>;

export { createAgentAccounts };
export type { AgentAccounts };
