import { DEFAULT_LOCAL_ACCOUNT_LABEL, LANE_ACCOUNT_AGENT_ID } from "../../shared/contracts/agent-accounts.ts";
import type { AgentAccount, LaneAccountLane, LaneAccounts } from "../../shared/contracts/agent-accounts.ts";

type JsonObject = Record<string, unknown>;

type SessionAccountHome =
  | { kind: "machine-login" }
  | { kind: "account"; account: AgentAccount }
  | { kind: "refused"; reason: string };

function resolveSessionAccountHome(accounts: readonly AgentAccount[], accountId: string | null | undefined, agentId: string): SessionAccountHome {
  if (!accountId) return { kind: "machine-login" };
  const account = accounts.find((candidate) => candidate.id === accountId);
  if (!account) return { kind: "refused", reason: `the account ${accountId} this session runs under no longer exists; pick another account for it` };
  if (account.agent !== agentId) return { kind: "refused", reason: `the account ${account.label} belongs to ${account.agent}, not ${agentId}` };
  return { kind: "account", account };
}

type NewSessionAccount = { accountId: string | null } | { refusal: string };

interface NewSessionAccountRequest {
  accounts: readonly AgentAccount[];
  defaults: Readonly<Record<string, string>>;
  requestedAccountId: string | null | undefined;
  agentId: string;
}

function resolveNewSessionAccount({ accounts, defaults, requestedAccountId, agentId }: NewSessionAccountRequest): NewSessionAccount {
  if (requestedAccountId === undefined) {
    const defaultAccount = accounts.find((account) => account.id === defaults[agentId] && account.agent === agentId);
    return { accountId: defaultAccount ? defaultAccount.id : null };
  }
  if (requestedAccountId === null) return { accountId: null };
  const account = accounts.find((candidate) => candidate.id === requestedAccountId);
  if (!account) return { refusal: `The account ${requestedAccountId} is not in config.json.` };
  if (account.agent !== agentId) return { refusal: `The account ${account.label} belongs to ${account.agent}, not ${agentId}.` };
  return { accountId: account.id };
}

const MACHINE_LOGIN_WORD = "machine";

interface SpawnedSessionAccountRequest {
  accounts: readonly AgentAccount[];
  defaults: Readonly<Record<string, string>>;
  parentAgentId: string;
  parentAccountId: string | null;
  childAgentId: string;
  canChildRunUnderAccount: boolean;
  requestedLabel: string | undefined;
  localLoginLabels: Readonly<Record<string, string>>;
}

function localLoginLabelOf(localLoginLabels: Readonly<Record<string, string>>, agentId: string): string {
  return Object.hasOwn(localLoginLabels, agentId) ? localLoginLabels[agentId] : DEFAULT_LOCAL_ACCOUNT_LABEL;
}

function accountChoicesText(childAgentId: string, childAgentAccounts: readonly AgentAccount[], localLoginLabel: string): string {
  const labels = [...childAgentAccounts.map((account) => account.label), localLoginLabel].map((label) => `"${label}"`);
  return `pick one of the ${childAgentId} accounts in Settings > Accounts by its label: ${labels.join(", ")}, or ${MACHINE_LOGIN_WORD} for this machine's login`;
}

function resolveSpawnedSessionAccount(request: SpawnedSessionAccountRequest): NewSessionAccount {
  const { accounts, defaults, parentAgentId, parentAccountId, childAgentId, canChildRunUnderAccount, requestedLabel, localLoginLabels } = request;
  if (requestedLabel === undefined && childAgentId === parentAgentId) return { accountId: parentAccountId };
  if (requestedLabel === undefined) return resolveNewSessionAccount({ accounts, defaults, requestedAccountId: undefined, agentId: childAgentId });
  const wantedLabel = requestedLabel.trim().toLowerCase();
  const childAgentAccounts = accounts.filter((account) => account.agent === childAgentId);
  const matchingAccounts = childAgentAccounts.filter((account) => account.label.trim().toLowerCase() === wantedLabel);
  if (wantedLabel === MACHINE_LOGIN_WORD && matchingAccounts.length > 0) return { refusal: `"${requestedLabel}" names both this machine's login and a ${childAgentId} account labelled so: rename that account in Settings > Accounts` };
  if (wantedLabel === MACHINE_LOGIN_WORD) return { accountId: null };
  const localLoginLabel = localLoginLabelOf(localLoginLabels, childAgentId);
  const isLocalLoginLabel = localLoginLabel.trim().toLowerCase() === wantedLabel;
  if (isLocalLoginLabel && matchingAccounts.length > 0) return { refusal: `"${requestedLabel}" names both the local login row and a ${childAgentId} account labelled so: rename one of them in Settings > Accounts, or pass ${MACHINE_LOGIN_WORD}` };
  if (isLocalLoginLabel) return { accountId: null };
  if (!canChildRunUnderAccount) return { refusal: `${childAgentId} sessions cannot run under an added account: drop account, or pass "${localLoginLabel}" or ${MACHINE_LOGIN_WORD}` };
  if (matchingAccounts.length === 0) return { refusal: `no ${childAgentId} account is labelled "${requestedLabel}": ${accountChoicesText(childAgentId, childAgentAccounts, localLoginLabel)}` };
  if (matchingAccounts.length > 1) return { refusal: `${matchingAccounts.length} ${childAgentId} accounts are labelled "${requestedLabel}": rename one in Settings > Accounts, or ${accountChoicesText(childAgentId, childAgentAccounts, localLoginLabel)}` };
  return { accountId: matchingAccounts[0].id };
}

interface LaneAccountRequest {
  accounts: readonly AgentAccount[];
  defaults: Readonly<Record<string, string>>;
  laneAccounts: LaneAccounts;
  lane: LaneAccountLane;
  agentId: string;
}

function resolveLaneAccountHome({ accounts, defaults, laneAccounts, lane, agentId }: LaneAccountRequest): SessionAccountHome {
  if (agentId !== LANE_ACCOUNT_AGENT_ID) return { kind: "machine-login" };
  const chosen = resolveNewSessionAccount({ accounts, defaults, requestedAccountId: laneAccounts[lane], agentId });
  if ("refusal" in chosen) return { kind: "refused", reason: `the ${lane} lane cannot start: ${chosen.refusal}` };
  return resolveSessionAccountHome(accounts, chosen.accountId, agentId);
}

interface LaneAccountConfig {
  agentAccounts?: readonly AgentAccount[];
  agentAccountDefaults?: Readonly<Record<string, string>>;
  laneAccounts?: LaneAccounts;
}

function laneAccountHomeFor(readConfig: () => LaneAccountConfig, lane: LaneAccountLane): (agentId: string) => SessionAccountHome {
  return (agentId) => {
    const config = readConfig();
    return resolveLaneAccountHome({
      accounts: config.agentAccounts ?? [],
      defaults: config.agentAccountDefaults ?? {},
      laneAccounts: config.laneAccounts ?? {},
      lane,
      agentId,
    });
  };
}

type SeededKeys = readonly string[] | { allExcept: readonly string[] };

function listSeededKeys(realFile: JsonObject, seededKeys: SeededKeys): readonly string[] {
  if (!("allExcept" in seededKeys)) return seededKeys;
  return Object.keys(realFile).filter((key) => !seededKeys.allExcept.includes(key));
}

function mergeSharedKeys(accountFile: JsonObject, realFile: JsonObject, sharedKeys: readonly string[], seededKeys: SeededKeys = []): JsonObject | null {
  const merged: JsonObject = { ...accountFile };
  let hasChanged = false;
  for (const key of listSeededKeys(realFile, seededKeys)) {
    if (!Object.hasOwn(realFile, key)) continue;
    if (Object.hasOwn(accountFile, key) && JSON.stringify(accountFile[key]) === JSON.stringify(realFile[key])) continue;
    merged[key] = realFile[key];
    hasChanged = true;
  }
  for (const key of sharedKeys) {
    const isInReal = Object.hasOwn(realFile, key);
    const isInAccount = Object.hasOwn(accountFile, key);
    if (!isInReal && !isInAccount) continue;
    if (!isInReal) {
      delete merged[key];
      hasChanged = true;
      continue;
    }
    if (isInAccount && JSON.stringify(accountFile[key]) === JSON.stringify(realFile[key])) continue;
    merged[key] = realFile[key];
    hasChanged = true;
  }
  return hasChanged ? merged : null;
}

export { laneAccountHomeFor, mergeSharedKeys, resolveNewSessionAccount, resolveSessionAccountHome, resolveSpawnedSessionAccount };
export type { SeededKeys, SessionAccountHome };
