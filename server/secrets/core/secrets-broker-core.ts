import { SECRET_MANAGER_LABELS, SecretApproval, SecretName } from '../../../shared/contracts/secrets.ts';
import type { NeedStatus, ProjectApprovals, SecretRequestCard, SecretSource } from '../../../shared/contracts/secrets.ts';

interface NeedingSession {
  id: string;
  project: string;
  cwd: string;
}

export function createSessionGrants() {
  const bySession = new Map<string, { project: string; once: Set<string>; requested: Set<string> }>();

  function get(session: NeedingSession) {
    const grant = bySession.get(session.id);
    return grant?.project === session.project ? grant : undefined;
  }

  function ensure(session: NeedingSession) {
    const grant = get(session) ?? { project: session.project, once: new Set<string>(), requested: new Set<string>() };
    bySession.set(session.id, grant);
    return grant;
  }

  function revoke(project: string, name: string): void {
    for (const grant of bySession.values()) {
      if (grant.project !== project) continue;
      grant.once.delete(name);
      grant.requested.delete(name);
    }
  }

  return { get, ensure, revoke, forget: (id: string) => bySession.delete(id) };
}

type CardFailure = NonNullable<SecretRequestCard['failure']>;

interface RequestCard {
  session: NeedingSession;
  names: string[];
  reason: string | null;
  phase: 'asking' | 'reading' | 'failed';
  readingName: string | null;
  missingNames: string[];
  rejectedNames: string[];
  failure: CardFailure | null;
}

type LaunchSecretsOutcome = { valuesByName: Record<string, string> } | { refusal: string };
type LaunchSecretsHold = LaunchSecretsOutcome | { held: Promise<LaunchSecretsOutcome> };

interface LaunchHold {
  names: string[];
  settle: (outcome: LaunchSecretsOutcome) => void;
}

const NOTE_BY_STATUS: Readonly<Record<NeedStatus, string>> = Object.freeze({
  delivered: 'approved for this session. Use glimmervoid secrets run --only NAME[,NAME] -- <command>',
  pending: "waiting on the operator's card in this session, where they approve it, typing its value there when the Glimmervoid vault lacks it (a 1Password vault gets the item added in 1Password); ask again once they answer, or run glimmervoid need --wait <names> to wait",
  denied: 'the operator denied it for this project; they lift a denial with Revoke in Settings > Vault, so ask again only once they say they did',
  'no-source': "no password manager is chosen in Glimmervoid yet; the operator was asked to pick one on this session's card, so ask again later",
  failed: 'the password manager could not read it',
});

const READER_CRASHED_MESSAGE = 'Glimmervoid could not run its password manager reader';

interface ProjectSecretState {
  approvals: Readonly<Record<string, SecretApproval>>;
  allowedOnceNames: ReadonlySet<string>;
  deliveredNames: ReadonlySet<string>;
  rejectedNames: ReadonlySet<string>;
  hasSource: boolean;
}

interface NeedDecision {
  statusByName: Record<string, NeedStatus>;
  namesToRead: string[];
  namesNeedingCard: string[];
  namesNeedingSource: string[];
}

type NeedExitCode = 0 | 10 | 20 | 30 | 1;

const EXIT_CODE_BY_STATUS: Readonly<Record<NeedStatus, NeedExitCode>> = Object.freeze({
  delivered: 0,
  pending: 10,
  denied: 20,
  'no-source': 30,
  failed: 1,
});

const STATUS_SEVERITY: readonly NeedStatus[] = ['failed', 'no-source', 'denied', 'pending', 'delivered'];

type NameOutcome = 'delivered' | 'denied' | 'no-source' | 'read' | 'card';

function outcomeOfName(state: ProjectSecretState, name: string): NameOutcome {
  if (state.rejectedNames.has(name) && state.hasSource && state.approvals[name]?.isAllowed !== false) return 'card';
  if (state.approvals[name]?.isAllowed === false) return 'denied';
  if (!state.hasSource) return 'no-source';
  if (state.approvals[name]?.isAllowed || state.allowedOnceNames.has(name)) return state.deliveredNames.has(name) ? 'delivered' : 'read';
  return 'card';
}

const STATUS_BY_OUTCOME: Readonly<Record<NameOutcome, NeedStatus>> = Object.freeze({
  delivered: 'delivered',
  denied: 'denied',
  'no-source': 'no-source',
  read: 'pending',
  card: 'pending',
});

function decideNeed(state: ProjectSecretState, names: readonly string[]): NeedDecision {
  const decision: NeedDecision = { statusByName: {}, namesToRead: [], namesNeedingCard: [], namesNeedingSource: [] };
  for (const name of new Set(names)) {
    const outcome = outcomeOfName(state, name);
    decision.statusByName[name] = STATUS_BY_OUTCOME[outcome];
    if (outcome === 'read') decision.namesToRead.push(name);
    if (outcome === 'card') decision.namesNeedingCard.push(name);
    if (outcome === 'no-source') decision.namesNeedingSource.push(name);
  }
  return decision;
}

function needExitCode(statusByName: Readonly<Record<string, NeedStatus>>): NeedExitCode {
  const statuses = new Set(Object.values(statusByName));
  const worstStatus = STATUS_SEVERITY.find((status) => statuses.has(status)) ?? 'delivered';
  return EXIT_CODE_BY_STATUS[worstStatus];
}

function sourceLabel(source: SecretSource): string {
  if (source.manager === 'age') return SECRET_MANAGER_LABELS.age;
  return `${SECRET_MANAGER_LABELS[source.manager]}, vault ${source.lookIn}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function secretsRecordOf(rawSecrets: unknown): Record<string, unknown> | null {
  if (rawSecrets === undefined || rawSecrets === null) return {};
  return isPlainRecord(rawSecrets) ? rawSecrets : null;
}

function byProjectOf(rawSecrets: unknown): Record<string, unknown> | null {
  const byProject = secretsRecordOf(rawSecrets)?.byProject ?? {};
  return isPlainRecord(byProject) ? byProject : null;
}

function projectEntriesOf(rawSecrets: unknown, project: string): Record<string, unknown> {
  const entries = byProjectOf(rawSecrets)?.[project];
  return isPlainRecord(entries) ? entries : {};
}

function approvalsOf(rawSecrets: unknown, project: string, names?: readonly string[]): Record<string, SecretApproval> {
  const approvals: Record<string, SecretApproval> = {};
  const entries = projectEntriesOf(rawSecrets, project);
  for (const name of names ?? Object.keys(entries)) {
    const approval = SecretApproval.safeParse(entries[name]);
    if (SecretName.safeParse(name).success && approval.success) approvals[name] = approval.data;
  }
  return approvals;
}

function approvalRowsOf(rawSecrets: unknown): ProjectApprovals[] {
  return Object.keys(byProjectOf(rawSecrets) ?? {}).sort().map((project) => ({
    project,
    approvals: Object.entries(approvalsOf(rawSecrets, project))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, approval]) => ({ name, isAllowed: approval.isAllowed })),
  })).filter((row) => row.approvals.length > 0);
}

function withProjectEntries(rawSecrets: unknown, project: string, entries: Record<string, unknown>): Record<string, unknown> | null {
  const secretsRecord = secretsRecordOf(rawSecrets);
  const byProject = byProjectOf(rawSecrets);
  if (!secretsRecord || !byProject) return null;
  const { [project]: _replaced, ...otherProjects } = byProject;
  const nextByProject = Object.keys(entries).length === 0 ? otherProjects : { ...otherProjects, [project]: entries };
  return { ...secretsRecord, byProject: nextByProject };
}

function withAllowedNames(rawSecrets: unknown, project: string, names: readonly string[], isAllowed = true): Record<string, unknown> | null {
  const entries = { ...projectEntriesOf(rawSecrets, project) };
  for (const name of names) entries[name] = { isAllowed };
  return withProjectEntries(rawSecrets, project, entries);
}

function withoutApproval(rawSecrets: unknown, project: string, name: string): Record<string, unknown> | null {
  const remaining = Object.fromEntries(Object.entries(projectEntriesOf(rawSecrets, project)).filter(([savedName]) => savedName !== name));
  return withProjectEntries(rawSecrets, project, remaining);
}

function withoutProjects(rawSecrets: unknown, isDropped: (project: string) => boolean): Record<string, unknown> | null {
  const secretsRecord = secretsRecordOf(rawSecrets);
  const byProject = byProjectOf(rawSecrets);
  if (!secretsRecord || !byProject) return null;
  return { ...secretsRecord, byProject: Object.fromEntries(Object.entries(byProject).filter(([project]) => !isDropped(project))) };
}

export { NOTE_BY_STATUS, READER_CRASHED_MESSAGE, approvalRowsOf, approvalsOf, decideNeed, needExitCode, sourceLabel, withAllowedNames, withoutApproval, withoutProjects };
export type { CardFailure, LaunchHold, LaunchSecretsHold, LaunchSecretsOutcome, NeedingSession, ProjectSecretState, RequestCard };
