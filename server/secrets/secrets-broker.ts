import { EventEmitter } from 'node:events';

import type { AgeFileRemove, AgeFileUpdate, AgentNeedReply, AgentSecretsEnvReply, NeedStatus, ProjectApprovals, SecretDecision, SecretRequestCard, SecretRevoke, SecretSource } from '../../shared/contracts/secrets.ts';
import type { Telemetry } from '../telemetry.ts';
import type { ReadOutcome, SaveFailure } from './core/fnox-core.ts';
import { commandValueProblem } from './core/secrets-command-core.ts';
import { NOTE_BY_STATUS, READER_CRASHED_MESSAGE, approvalRowsOf, approvalsOf, createSessionGrants, decideNeed, sourceLabel, withAllowedNames, withoutApproval } from './core/secrets-broker-core.ts';
import type { CardFailure, LaunchHold, LaunchSecretsHold, LaunchSecretsOutcome, NeedingSession, ProjectSecretState, RequestCard } from './core/secrets-broker-core.ts';
import { clock } from '../../shared/clock.ts';

interface SecretsBrokerOptions {
  readSecrets: () => unknown;
  writeSecrets: (mutate: (rawSecrets: unknown) => Record<string, unknown> | null) => Promise<boolean>;
  currentSource: () => SecretSource | null;
  readSecret: (source: SecretSource, name: string) => Promise<ReadOutcome>;
  saveToAgeFile?: (name: string, value: string) => Promise<SaveFailure | null>;
  removeFromAgeFile?: (name: string) => Promise<SaveFailure | null>;
  listAgeFileNames?: () => Promise<string[]>;
  warn?: (message: string) => void;
  now?: () => number;
  telemetry?: Pick<Telemetry, 'capture'> | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type HeldWaitOutcome = 'changed' | 'timed-out' | 'session-ended';

interface HeldWaiter {
  sessionId: string;
  wake: (outcome: HeldWaitOutcome) => void;
}

function createSecretsBroker({ readSecrets, writeSecrets, currentSource, readSecret, saveToAgeFile = async () => ({ message: 'Glimmervoid cannot save values on this host', detail: '' }), removeFromAgeFile = async () => ({ message: 'Glimmervoid cannot remove values on this host', detail: '' }), listAgeFileNames = async () => [], warn = console.warn, now = clock.nowMs, telemetry = null }: SecretsBrokerOptions) {
  const events = new EventEmitter();
  const cardsBySession = new Map<string, RequestCard>();
  const decidingSessionIds = new Set<string>();
  const grants = createSessionGrants();
  const deliveredValuesBySession = new Map<string, Set<string>>();
  const launchHoldsBySession = new Map<string, LaunchHold>();
  const heldWaiters = new Set<HeldWaiter>();
  let asksInFlight = 0;

  function wakeHeldWaiters(sessionId: string | null, outcome: HeldWaitOutcome): void {
    if (outcome === 'changed' && asksInFlight > 0) return;
    for (const waiter of [...heldWaiters]) {
      if (sessionId === null || waiter.sessionId === sessionId) waiter.wake(outcome);
    }
  }

  events.on('card-changed', ({ sessionId }: { sessionId: string }) => wakeHeldWaiters(sessionId, 'changed'));
  events.on('delivered', (sessionId: string) => wakeHeldWaiters(sessionId, 'changed'));
  events.on('approvals-changed', () => wakeHeldWaiters(null, 'changed'));
  let ageFileNames: string[] = [];
  let isAgeFileListStale = true;
  let pendingAgeFileList: Promise<void> | null = null;

  async function readAgeFileNames(): Promise<void> {
    try {
      ageFileNames = await listAgeFileNames();
      isAgeFileListStale = false;
      events.emit('approvals-changed');
    } catch (error) {
      isAgeFileListStale = true;
      warn(`[vault] could not list the names in the Glimmervoid vault: ${errorText(error)}`);
    }
  }

  function refreshAgeFileNames(): Promise<void> {
    pendingAgeFileList ??= readAgeFileNames().finally(() => { pendingAgeFileList = null; });
    return pendingAgeFileList;
  }
  void refreshAgeFileNames();

  function projectState(session: NeedingSession, hasSource: boolean, rejectedNames: readonly string[] = [], launchNames?: readonly string[]): ProjectSecretState {
    return {
      approvals: approvalsOf(readSecrets(), session.project, launchNames),
      allowedOnceNames: grants.get(session)?.once ?? new Set(),
      deliveredNames: launchNames ? new Set() : grants.get(session)?.requested ?? new Set(),
      rejectedNames: new Set([...rejectedNames, ...(cardsBySession.get(session.id)?.rejectedNames ?? [])]),
      hasSource,
    };
  }

  function cardView(card: RequestCard): SecretRequestCard {
    const source = currentSource();
    const phase = card.phase === 'asking' && source === null ? 'needs-source' : card.phase;
    const missingNames = source?.manager === 'age' ? card.missingNames.filter((name) => card.names.includes(name)) : [];
    return { names: [...card.names], reason: card.reason, phase, readingName: card.readingName, missingNames, rejectedNames: [...card.rejectedNames], from: source === null ? null : sourceLabel(source), failure: card.failure };
  }

  function emitCard(sessionId: string, newNames: readonly string[]): void {
    const card = cardsBySession.get(sessionId);
    events.emit('card-changed', { sessionId, card: card ? cardView(card) : null, newNames });
  }

  function unsavedAgeFileNames(names: readonly string[]): string[] {
    if (currentSource()?.manager !== 'age' || isAgeFileListStale) return [];
    return names.filter((name) => !ageFileNames.includes(name));
  }

  function raiseCard(session: NeedingSession, names: readonly string[], reason: string | null, rejectedNames: readonly string[] = []): void {
    if (names.length === 0) return;
    const card: RequestCard = cardsBySession.get(session.id) ?? { session, names: [], reason: null, phase: 'asking', readingName: null, missingNames: [], rejectedNames: [], failure: null };
    const newNames = names.filter((name) => !card.names.includes(name));
    const newRejectedNames = rejectedNames.filter((name) => names.includes(name) && !card.rejectedNames.includes(name));
    const isReasonNew = reason !== null && reason !== card.reason;
    if (newNames.length === 0 && newRejectedNames.length === 0 && !isReasonNew) return;
    card.names = [...card.names, ...newNames];
    card.rejectedNames = [...card.rejectedNames, ...newRejectedNames];
    const replacedAgeFileNames = currentSource()?.manager === 'age' ? newRejectedNames : [];
    card.missingNames = [...new Set([...card.missingNames, ...unsavedAgeFileNames(newNames), ...replacedAgeFileNames])];
    card.reason = reason ?? card.reason;
    cardsBySession.set(session.id, card);
    emitCard(session.id, [...new Set([...newNames, ...newRejectedNames])]);
  }

  function keepCardNames(card: RequestCard, keptNames: readonly string[]): void {
    card.names = [...keptNames];
    card.rejectedNames = card.rejectedNames.filter((name) => card.names.includes(name));
  }

  function closeCard(sessionId: string): void {
    if (!cardsBySession.delete(sessionId)) return;
    emitCard(sessionId, []);
  }

  function addDeliveredValues(sessionId: string, values: readonly string[]): void {
    const masked = deliveredValuesBySession.get(sessionId) ?? new Set<string>();
    const previousSize = masked.size;
    for (const value of values) masked.add(value);
    if (masked.size === previousSize) return;
    deliveredValuesBySession.set(sessionId, masked);
    events.emit('delivered', sessionId);
  }

  function startReading(session: NeedingSession, names: readonly string[]): RequestCard {
    const card: RequestCard = cardsBySession.get(session.id) ?? { session, names: [], reason: null, phase: 'reading', readingName: null, missingNames: [], rejectedNames: [], failure: null };
    card.names = [...names, ...card.names.filter((name) => !names.includes(name))];
    card.phase = 'reading';
    card.missingNames = card.missingNames.filter((name) => !names.includes(name));
    card.failure = null;
    cardsBySession.set(session.id, card);
    return card;
  }

  function showReading(card: RequestCard, name: string): void {
    card.readingName = name;
    emitCard(card.session.id, []);
  }

  function finishReading(card: RequestCard, deliveredNames: readonly string[], failure: CardFailure | null): void {
    if (cardsBySession.get(card.session.id) !== card) return;
    keepCardNames(card, card.names.filter((name) => !deliveredNames.includes(name)));
    card.readingName = null;
    card.failure = failure;
    card.phase = failure === null ? 'asking' : 'failed';
    if (card.names.length === 0) {
      closeCard(card.session.id);
      return;
    }
    emitCard(card.session.id, []);
  }

  async function readValuesInOrder(card: RequestCard, source: SecretSource, names: readonly string[]): Promise<{ valuesByName: Record<string, string>; failedName: string | null; failure: CardFailure | null }> {
    const valuesByName: Record<string, string> = {};
    for (const name of names) {
      showReading(card, name);
      const outcome = await readSecret(source, name).catch((error: unknown): ReadOutcome => ({ failure: { kind: 'unavailable', message: READER_CRASHED_MESSAGE, detail: errorText(error) } }));
      if ('failure' in outcome && outcome.failure.kind === 'not-found' && source.manager === 'age') card.missingNames = [...card.missingNames, name];
      if ('failure' in outcome) return { valuesByName, failedName: name, failure: { message: outcome.failure.message, detail: outcome.failure.detail } };
      const problem = commandValueProblem(name, outcome.value, process.platform);
      if (problem) return { valuesByName, failedName: name, failure: { message: problem, detail: '' } };
      valuesByName[name] = outcome.value;
    }
    return { valuesByName, failedName: null, failure: null };
  }

  async function validateRequestedNames(session: NeedingSession, names: readonly string[]) {
    const source = currentSource();
    if (source === null) return;
    const card = startReading(session, names);
    const read = await readValuesInOrder(card, source, names);
    if (cardsBySession.get(session.id) !== card) return;
    const verified = Object.keys(read.valuesByName);
    const { requested } = grants.ensure(session);
    for (const name of verified) requested.add(name);
    addDeliveredValues(session.id, Object.values(read.valuesByName));
    finishReading(card, verified, read.failure);
    return read;
  }

  function readOnDecision(session: NeedingSession, names: readonly string[]): void {
    void validateRequestedNames(session, names).catch((error: unknown) => {
      const card = cardsBySession.get(session.id);
      if (card) finishReading(card, [], { message: READER_CRASHED_MESSAGE, detail: errorText(error) });
    });
  }

  async function readForLaunch(session: NeedingSession, source: SecretSource, names: readonly string[]): Promise<LaunchSecretsOutcome | null> {
    const card = startReading(session, names);
    const read = await readValuesInOrder(card, source, names);
    if (cardsBySession.get(session.id) !== card) return { refusal: 'the session ended' };
    if (launchDecision(session, names).namesToRead.length !== names.length) {
      finishReading(card, names, null);
      return { refusal: 'approval changed during the vault read' };
    }
    if (read.failure !== null) {
      finishReading(card, [], read.failure);
      return null;
    }
    finishReading(card, names, null);
    addDeliveredValues(session.id, Object.values(read.valuesByName));
    return { valuesByName: read.valuesByName };
  }

  function settleLaunchHold(sessionId: string, outcome: LaunchSecretsOutcome): void {
    const hold = launchHoldsBySession.get(sessionId);
    if (!hold) return;
    launchHoldsBySession.delete(sessionId);
    hold.settle(outcome);
  }

  function launchNamesIn(sessionId: string, names: readonly string[]): string[] {
    const hold = launchHoldsBySession.get(sessionId);
    return hold ? names.filter((name) => hold.names.includes(name)) : [];
  }

  async function readHeldLaunch(session: NeedingSession, approvedNames: readonly string[]): Promise<void> {
    const hold = launchHoldsBySession.get(session.id);
    const source = currentSource();
    if (!hold || source === null || !hold.names.every((name) => approvedNames.includes(name))) return;
    const outcome = await readForLaunch(session, source, hold.names).catch((error: unknown) => {
      const card = cardsBySession.get(session.id);
      if (card) finishReading(card, [], { message: READER_CRASHED_MESSAGE, detail: errorText(error) });
      return null;
    });
    if (outcome !== null) settleLaunchHold(session.id, outcome);
  }

  async function readApprovedForLaunch(session: NeedingSession, source: SecretSource, names: readonly string[]): Promise<LaunchSecretsOutcome> {
    const prior = cardsBySession.get(session.id);
    const priorState = prior?.phase === 'failed' ? { phase: 'failed' as const, failure: prior.failure } : { phase: 'asking' as const, failure: null };
    const outcome = await readForLaunch(session, source, names).catch(() => null);
    if (outcome !== null) return outcome;
    const card = cardsBySession.get(session.id);
    const detail = card?.failure ? `: ${card.failure.message}` : '';
    if (card) withoutCardNames(Object.assign(card, card === prior ? priorState : { phase: 'asking', failure: null }, { readingName: null }), names);
    return { refusal: `${names.join(', ')} could not be read from the vault${detail}` };
  }

  function launchDecision(session: NeedingSession, names: readonly string[]): ReturnType<typeof decideNeed> {
    const state = projectState(session, currentSource() !== null, [], names);
    return decideNeed(state, names);
  }

  function deniedLaunchNames(session: NeedingSession, names: readonly string[]): string[] {
    const decision = launchDecision(session, names);
    return names.filter((name) => decision.statusByName[name] === 'denied');
  }

  async function holdForLaunch(session: NeedingSession, names: readonly string[], reason: string): Promise<LaunchSecretsHold> {
    await relistAgeFileForCard();
    const source = currentSource();
    const decision = launchDecision(session, names);
    const deniedNames = names.filter((name) => decision.statusByName[name] === 'denied');
    if (deniedNames.length > 0) return { refusal: `${deniedNames.join(', ')} is denied for this project` };
    settleLaunchHold(session.id, { refusal: 'a newer start replaced this one' });
    const isEveryNameReadable = decision.namesToRead.length === names.length;
    if (isEveryNameReadable && source !== null) return readApprovedForLaunch(session, source, names);
    const held = new Promise<LaunchSecretsOutcome>((resolve) => launchHoldsBySession.set(session.id, { names: [...names], settle: resolve }));
    raiseCard(session, names, reason);
    return { held };
  }

  async function relistAgeFileForCard(): Promise<void> {
    if (currentSource()?.manager === 'age') await readAgeFileNames();
  }

  async function need(session: NeedingSession, names: readonly string[], reason: string | null = null, rejectedNames: readonly string[] = []): Promise<AgentNeedReply> {
    await relistAgeFileForCard();
    const grant = grants.get(session);
    for (const name of rejectedNames) {
      grant?.requested.delete(name);
      grant?.once.delete(name);
    }
    const decision = decideNeed(projectState(session, currentSource() !== null, rejectedNames), names);
    raiseCard(session, [...decision.namesNeedingSource, ...decision.namesNeedingCard], reason, rejectedNames);
    const canRead = decision.namesToRead.length > 0 && cardsBySession.get(session.id)?.phase !== 'reading';
    const read = canRead ? await validateRequestedNames(session, decision.namesToRead) : undefined;
    const results = Object.entries(decision.statusByName).map(([name, decidedStatus]) => {
      const status: NeedStatus = read?.failedName === name ? 'failed' : read?.valuesByName[name] ? 'delivered' : decidedStatus;
      return { name, status, note: NOTE_BY_STATUS[status] };
    });
    reportAnswer(results.map((result) => result.status));
    return { ok: true, results, envFile: null };
  }

  async function askCounted(session: NeedingSession, names: readonly string[], reason: string | null, rejectedNames: readonly string[]): Promise<AgentNeedReply> {
    asksInFlight += 1;
    try {
      return await need(session, names, reason, rejectedNames);
    } finally {
      asksInFlight -= 1;
    }
  }

  function nextChangeFor(sessionId: string, waitMs: number): Promise<HeldWaitOutcome> {
    return new Promise((resolve) => {
      const waiter: HeldWaiter = {
        sessionId,
        wake: (outcome) => {
          clearTimeout(timer);
          heldWaiters.delete(waiter);
          resolve(outcome);
        },
      };
      const timer = setTimeout(() => waiter.wake('timed-out'), waitMs);
      heldWaiters.add(waiter);
    });
  }

  async function needWithin(session: NeedingSession, names: readonly string[], reason: string | null, waitMs: number, rejectedNames: readonly string[] = []): Promise<AgentNeedReply> {
    const waitEndsAtMs = now() + waitMs;
    let unraisedRejectedNames = rejectedNames;
    for (;;) {
      const reply = await askCounted(session, names, reason, unraisedRejectedNames);
      unraisedRejectedNames = [];
      const remainingMs = waitEndsAtMs - now();
      if (!reply.results.some((result) => result.status === 'pending') || remainingMs <= 0) return reply;
      if (await nextChangeFor(session.id, remainingMs) !== 'changed') return reply;
    }
  }

  async function envFor(session: NeedingSession, only: readonly string[]): Promise<AgentSecretsEnvReply> {
    const refused = (commandStatus: NeedStatus): AgentSecretsEnvReply => ({ ok: true, commandStatus, valuesByName: {}, missingNames: [...only] });
    const grant = grants.get(session);
    const source = currentSource();
    const decision = launchDecision(session, only);
    if (only.some((name) => decision.statusByName[name] === 'denied')) return refused('denied');
    if (source === null) return refused('no-source');
    if (cardsBySession.get(session.id)?.phase === 'reading' || decidingSessionIds.has(session.id) || launchHoldsBySession.has(session.id)) return refused('pending');
    if (!grant || !only.length || only.some((name) => !grant.requested.has(name)) || decision.namesToRead.length !== only.length) return refused('failed');
    const outcome = await readApprovedForLaunch(session, source, only);
    if ('refusal' in outcome || grants.get(session) !== grant || only.some((name) => !grant.requested.has(name))) return refused('failed');
    for (const name of only) {
      if (grant.once.delete(name)) grant.requested.delete(name);
    }
    return { ok: true, commandStatus: 'delivered', valuesByName: outcome.valuesByName, missingNames: [] };
  }

  function reportAnswer(statuses: readonly NeedStatus[]): void {
    const countOf = (status: NeedStatus) => statuses.filter((answeredStatus) => answeredStatus === status).length;
    telemetry?.capture('vault_secret_answered', {
      delivered_count: countOf('delivered'),
      pending_count: countOf('pending'),
      denied_count: countOf('denied'),
      no_source_count: countOf('no-source'),
      failed_count: countOf('failed'),
    });
  }

  async function denyAlways(project: string, names: readonly string[]): Promise<string | null> {
    const isSaved = await writeSecrets((rawSecrets) => withAllowedNames(rawSecrets, project, names, false));
    if (!isSaved) return 'Glimmervoid could not save the denial to config.json.';
    events.emit('approvals-changed');
    return null;
  }

  async function allowAlways(project: string, names: readonly string[]): Promise<string | null> {
    const isSaved = await writeSecrets((rawSecrets) => withAllowedNames(rawSecrets, project, names));
    if (!isSaved) return 'Glimmervoid could not save the approval to config.json.';
    events.emit('approvals-changed');
    return null;
  }

  function withoutCardNames(card: RequestCard, names: readonly string[]): void {
    keepCardNames(card, card.names.filter((name) => !names.includes(name)));
    if (card.names.length === 0) { closeCard(card.session.id); return; }
    emitCard(card.session.id, []);
  }

  async function saveTypedValues(card: RequestCard, names: readonly string[], newValuesByName: Readonly<Record<string, string>>): Promise<string | null> {
    if (currentSource()?.manager !== 'age') return null;
    const storedNames = await listAgeFileNames().catch((): string[] => []);
    for (const name of card.missingNames.filter((name) => storedNames.includes(name) && !card.rejectedNames.includes(name))) forgetMissingName(name);
    const missingNames = card.missingNames.filter((name) => names.includes(name));
    const typedValuesByName = Object.fromEntries(missingNames.map((name) => [name, (newValuesByName[name] ?? '').trim()]));
    const unfilledNames = missingNames.filter((name) => typedValuesByName[name] === '');
    if (unfilledNames.length > 0) return `Type a value for ${unfilledNames.join(', ')} first, so it can be saved to the Glimmervoid vault.`;
    for (const [name, value] of Object.entries(typedValuesByName)) {
      const problem = commandValueProblem(name, value, process.platform);
      if (problem) return problem;
    }
    for (const name of missingNames) {
      const refusal = await saveTypedValue(name, typedValuesByName[name] ?? '');
      if (refusal !== null) return refusal;
      forgetMissingName(name);
    }
    if (missingNames.length > 0) void refreshAgeFileNames();
    return null;
  }

  async function saveTypedValue(name: string, value: string): Promise<string | null> {
    const failure = await saveToAgeFile(name, value);
    if (failure === null) return null;
    return failure.detail === '' ? `${failure.message}.` : `${failure.message}: ${failure.detail}`;
  }

  function forgetMissingName(savedName: string): void {
    for (const [sessionId, card] of cardsBySession) {
      if (!card.missingNames.includes(savedName)) continue;
      card.missingNames = card.missingNames.filter((name) => name !== savedName);
      emitCard(sessionId, []);
    }
  }

  async function decide({ id, choice, names: shownNames, newValuesByName = {} }: SecretDecision): Promise<string | null> {
    const card = cardsBySession.get(id);
    if (!card) return 'This secret request was already answered.';
    if (card.phase === 'reading' || decidingSessionIds.has(id)) return 'This secret request is already being read.';
    const names = card.names.filter((name) => shownNames.includes(name));
    if (names.length === 0) return 'This secret request changed. Look at the card again.';
    decidingSessionIds.add(id);
    try {
      if (choice === 'deny') return await denyCardNames(card, names);
      return await allowCardNames(card, choice, names, newValuesByName);
    } finally {
      decidingSessionIds.delete(id);
    }
  }

  async function denyCardNames(card: RequestCard, names: readonly string[]): Promise<string | null> {
    const { session } = card;
    const approvals = approvalsOf(readSecrets(), session.project);
    const refusal = await denyAlways(session.project, names.filter((name) => approvals[name]?.isAllowed !== true));
    if (refusal !== null) return refusal;
    withoutCardNames(card, names);
    if (launchNamesIn(session.id, names).length > 0) settleLaunchHold(session.id, { refusal: `the operator denied ${names.join(', ')}` });
    return null;
  }

  async function allowCardNames(card: RequestCard, choice: SecretDecision['choice'], names: readonly string[], newValuesByName: Readonly<Record<string, string>>): Promise<string | null> {
    const { session } = card;
    if (currentSource() === null) return 'Choose the vault Glimmervoid reads secrets from first: type it in Look in under Settings > Vault.';
    const saveRefusal = await saveTypedValues(card, names, newValuesByName);
    if (saveRefusal !== null) return saveRefusal;
    if (cardsBySession.get(session.id) !== card) return 'This secret request was already answered.';
    if (choice === 'allow-once') {
      const { once } = grants.ensure(session);
      for (const name of names) once.add(name);
    }
    const refusal = choice === 'allow-always' ? await allowAlways(session.project, names) : null;
    if (refusal !== null) return refusal;
    const launchNames = launchNamesIn(session.id, names);
    const neededNames = names.filter((name) => !launchNames.includes(name));
    if (launchNames.length > 0) void readHeldLaunch(session, launchNames);
    if (neededNames.length > 0) readOnDecision(session, neededNames);
    return null;
  }

  function refreshCards(): void {
    for (const [sessionId, card] of cardsBySession) {
      if (card.phase === 'asking') card.missingNames = [...new Set([...unsavedAgeFileNames(card.names), ...card.rejectedNames])];
      emitCard(sessionId, []);
    }
  }

  async function revoke({ project, name }: SecretRevoke): Promise<string | null> {
    const isSaved = await writeSecrets((rawSecrets) => withoutApproval(rawSecrets, project, name));
    if (!isSaved) return 'Glimmervoid could not save the change to config.json.';
    grants.revoke(project, name);
    events.emit('approvals-changed');
    return null;
  }

  function requestsSnapshot(): Record<string, SecretRequestCard> {
    return Object.fromEntries([...cardsBySession].map(([sessionId, card]) => [sessionId, cardView(card)]));
  }

  function approvalsMessage(): { type: 'secret-approvals'; projects: ProjectApprovals[]; ageFileNames: string[] } {
    if (isAgeFileListStale) void refreshAgeFileNames();
    return { type: 'secret-approvals', projects: approvalRowsOf(readSecrets()), ageFileNames: [...ageFileNames] };
  }

  async function removeAgeFileName({ name }: AgeFileRemove): Promise<string | null> {
    const failure = await removeFromAgeFile(name);
    await refreshAgeFileNames();
    if (failure === null) return null;
    return failure.detail === '' ? `${failure.message}.` : `${failure.message}: ${failure.detail}`;
  }

  async function updateAgeFileValue({ name, value }: AgeFileUpdate): Promise<string | null> {
    if (currentSource()?.manager !== 'age') return 'Glimmervoid reads secrets from 1Password, so update the item there.';
    const trimmed = value.trim();
    const problem = commandValueProblem(name, trimmed, process.platform);
    if (problem) return problem;
    const refusal = await saveTypedValue(name, trimmed);
    await refreshAgeFileNames();
    return refusal;
  }

  function deliveredValuesOf(sessionId: string): string[] {
    return [...(deliveredValuesBySession.get(sessionId) ?? [])];
  }

  function forgetSession(sessionId: string): void {
    grants.forget(sessionId);
    deliveredValuesBySession.delete(sessionId);
    settleLaunchHold(sessionId, { refusal: 'the session ended' });
    wakeHeldWaiters(sessionId, 'session-ended');
    closeCard(sessionId);
  }

  return { events, need, needWithin, holdForLaunch, deniedLaunchNames, envFor, decide, revoke, requestsSnapshot, approvalsMessage, removeAgeFileName, updateAgeFileValue, forgetSession, refreshCards, deliveredValuesOf };
}

type SecretsBroker = ReturnType<typeof createSecretsBroker>;

export { createSecretsBroker };
export type { SecretsBroker };
