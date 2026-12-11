import { EventEmitter } from 'node:events';
import path from 'node:path';

import type { AgeFileRemove, AgeFileUpdate, AgentNeedReply, AgentSecretsEnvReply, NeedStatus, ProjectApprovals, SecretDecision, SecretRequestCard, SecretRevoke, SecretSource } from '../../shared/contracts/secrets.ts';
import type { Telemetry } from '../telemetry.ts';
import type { EnvFileWrite } from './env-file.ts';
import type { WrittenDirectory, WrittenSecretNamesStore } from './written-secret-names.ts';
import type { ReadOutcome, SaveFailure } from './core/fnox-core.ts';
import { unwritableEnvNames } from './core/env-file-core.ts';
import { approvalRowsOf, approvalsOf, decideNeed, sourceLabel, withAllowedNames, withoutApproval } from './core/secrets-broker-core.ts';
import type { ProjectSecretState } from './core/secrets-broker-core.ts';
import { clock } from '../../shared/clock.ts';

interface NeedingSession {
  id: string;
  project: string;
  cwd: string;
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

interface Delivery {
  statusByName: Record<string, NeedStatus>;
  noteByName: Record<string, string>;
  envFile: string | null;
}

interface DeliveredName {
  cwd: string;
  envFile: string;
}

type LaunchSecretsOutcome = { valuesByName: Record<string, string> } | { refusal: string };
type LaunchSecretsHold = LaunchSecretsOutcome | { held: Promise<LaunchSecretsOutcome> };

interface LaunchHold {
  names: string[];
  settle: (outcome: LaunchSecretsOutcome) => void;
}

interface SecretsBrokerOptions {
  readSecrets: () => unknown;
  writeSecrets: (mutate: (rawSecrets: unknown) => Record<string, unknown> | null) => Promise<boolean>;
  currentSource: () => SecretSource | null;
  readSecret: (source: SecretSource, name: string) => Promise<ReadOutcome>;
  saveToAgeFile?: (name: string, value: string) => Promise<SaveFailure | null>;
  removeFromAgeFile?: (name: string) => Promise<SaveFailure | null>;
  listAgeFileNames?: () => Promise<string[]>;
  warn?: (message: string) => void;
  writeEnvFile?: (directory: string, valuesByName: Readonly<Record<string, string>>) => Promise<EnvFileWrite>;
  readEnvValues?: (directory: string) => Promise<Readonly<Record<string, string>>>;
  writtenNames?: WrittenSecretNamesStore;
  now?: () => number;
  telemetry?: Pick<Telemetry, 'capture'> | null;
}

function deliveredNote(envFile: string): string {
  return `written to ${envFile}; never read or print it: run the command that needs it as glimmervoid secrets run -- <command>, or let your framework's env loading read it`;
}

const NOTE_BY_STATUS: Readonly<Record<NeedStatus, string>> = Object.freeze({
  delivered: deliveredNote('the env file'),
  pending: "waiting on the operator's card in this session, where they approve it, typing its value there when the Glimmervoid vault lacks it (a 1Password vault gets the item added in 1Password); ask again once they answer, or run glimmervoid need --wait <names> to wait",
  denied: 'the operator denied it for this project; they lift a denial with Revoke in Settings > Vault, so ask again only once they say they did',
  'no-source': "no password manager is chosen in Glimmervoid yet; the operator was asked to pick one on this session's card, so ask again later",
  failed: 'the password manager could not read it',
});

const READER_CRASHED_MESSAGE = 'Glimmervoid could not run its password manager reader';

function writtenSummary(deliveredNames: readonly string[]): string {
  if (deliveredNames.length === 0) return 'Nothing was written.';
  return `${deliveredNames.join(', ')} ${deliveredNames.length === 1 ? 'was' : 'were'} written to the env file; the rest were not.`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type HeldWaitOutcome = 'changed' | 'timed-out' | 'session-ended';

interface HeldWaiter {
  sessionId: string;
  wake: (outcome: HeldWaitOutcome) => void;
}

interface AgeFileReplacement {
  isSaved: boolean;
  refusal: string | null;
}

function createSecretsBroker({ readSecrets, writeSecrets, currentSource, readSecret, saveToAgeFile = async () => ({ message: 'Glimmervoid cannot save values on this host', detail: '' }), removeFromAgeFile = async () => ({ message: 'Glimmervoid cannot remove values on this host', detail: '' }), listAgeFileNames = async () => [], warn = console.warn, writeEnvFile = async () => ({ ok: false, reason: 'no env file writer' }), readEnvValues = async () => ({}), writtenNames = { remember: async () => undefined, namesIn: async () => [], directoriesHolding: async () => [] }, now = clock.nowMs, telemetry = null }: SecretsBrokerOptions) {
  const events = new EventEmitter();
  const cardsBySession = new Map<string, RequestCard>();
  const decidingSessionIds = new Set<string>();
  const allowedOnceNamesBySession = new Map<string, Set<string>>();
  const deliveriesBySession = new Map<string, Map<string, DeliveredName>>();
  const deliveredValuesBySession = new Map<string, Set<string>>();
  const launchHoldsBySession = new Map<string, LaunchHold>();
  const seededSessionsById = new Map<string, NeedingSession>();
  const updatesByName = new Map<string, Promise<AgeFileReplacement>>();
  const failedEnvWritesByName = new Map<string, Map<string, string>>();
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

  function deliveredNamesFor(session: NeedingSession): Map<string, string> {
    const deliveries = deliveriesBySession.get(session.id) ?? new Map<string, DeliveredName>();
    return new Map([...deliveries].filter(([, delivery]) => delivery.cwd === session.cwd).map(([name, delivery]) => [name, delivery.envFile]));
  }

  function projectState(session: NeedingSession, hasSource: boolean, rejectedNames: readonly string[] = []): ProjectSecretState {
    return {
      approvals: approvalsOf(readSecrets(), session.project),
      allowedOnceNames: allowedOnceNamesBySession.get(session.id) ?? new Set(),
      deliveredNames: new Set(deliveredNamesFor(session).keys()),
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
    deliveredValuesBySession.set(sessionId, new Set([...deliveredValuesOf(sessionId), ...values]));
    events.emit('delivered', sessionId);
  }

  function rememberDelivery(session: NeedingSession, envFile: string, valuesByName: Readonly<Record<string, string>>): void {
    const deliveries = deliveriesBySession.get(session.id) ?? new Map<string, DeliveredName>();
    for (const name of Object.keys(valuesByName)) deliveries.set(name, { cwd: session.cwd, envFile });
    deliveriesBySession.set(session.id, deliveries);
    addDeliveredValues(session.id, Object.values(valuesByName));
  }

  async function seedMasks(session: NeedingSession): Promise<string | null> {
    seededSessionsById.set(session.id, session);
    const approvedNames = Object.entries(approvalsOf(readSecrets(), session.project)).filter(([, approval]) => approval.isAllowed).map(([name]) => name);
    try {
      const maskedNames = new Set([...approvedNames, ...await writtenNames.namesIn(session.cwd)]);
      if (maskedNames.size === 0) return null;
      const envValues = await readEnvValues(session.cwd);
      const maskedValues = [...maskedNames].map((name) => envValues[name] ?? '').filter((value) => value !== '');
      if (maskedValues.length > 0) addDeliveredValues(session.id, maskedValues);
      return null;
    } catch (error) {
      return `could not read the env file of session ${session.id} to mask its secrets: ${errorText(error)}`;
    }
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
      if (unwritableEnvNames({ [name]: outcome.value }).length > 0) return { valuesByName, failedName: name, failure: { message: `${name} holds every kind of quote, so no env file reader would get it back unchanged`, detail: '' } };
      valuesByName[name] = outcome.value;
    }
    return { valuesByName, failedName: null, failure: null };
  }

  async function readAndDeliver(session: NeedingSession, names: readonly string[]): Promise<Delivery> {
    const source = currentSource();
    if (source === null) return { statusByName: Object.fromEntries(names.map((name) => [name, 'no-source'])), noteByName: {}, envFile: null };
    const card = startReading(session, names);
    const read = await readValuesInOrder(card, source, names);
    const readNames = Object.keys(read.valuesByName);
    const written = readNames.length === 0 ? null : await writeEnvFile(session.cwd, read.valuesByName);
    const writeFailure = written !== null && !written.ok ? { message: written.reason, detail: '' } : null;
    const deliveredNames = written?.ok ? readNames : [];
    if (written?.ok) await writtenNames.remember(session.cwd, readNames, session.project);
    if (written?.ok && cardsBySession.get(session.id) === card) rememberDelivery(session, written.envFile, read.valuesByName);
    const failure = writeFailure ?? read.failure;
    finishReading(card, deliveredNames, failure === null ? null : { ...failure, message: `${failure.message}. ${writtenSummary(deliveredNames)}` });
    const failedNames = writeFailure ? readNames : [read.failedName].filter((name) => name !== null);
    const statusByName: Record<string, NeedStatus> = {};
    const noteByName: Record<string, string> = {};
    for (const name of names) {
      statusByName[name] = deliveredNames.includes(name) ? 'delivered' : failedNames.includes(name) ? 'failed' : 'pending';
      if (statusByName[name] === 'delivered' && written?.ok) noteByName[name] = deliveredNote(written.envFile);
      if (statusByName[name] === 'failed' && failure !== null) noteByName[name] = `the password manager could not read it: ${failure.message}`;
    }
    return { statusByName, noteByName, envFile: written?.ok ? written.envFile : null };
  }

  function readOnDecision(session: NeedingSession, names: readonly string[]): void {
    void readAndDeliver(session, names).catch((error: unknown) => {
      const card = cardsBySession.get(session.id);
      if (card) finishReading(card, [], { message: READER_CRASHED_MESSAGE, detail: errorText(error) });
    });
  }

  async function readForLaunch(session: NeedingSession, source: SecretSource, names: readonly string[]): Promise<LaunchSecretsOutcome | null> {
    const card = startReading(session, names);
    const read = await readValuesInOrder(card, source, names);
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
    const outcome = await readForLaunch(session, source, names).catch(() => null);
    if (outcome !== null) return outcome;
    const failure = cardsBySession.get(session.id)?.failure ?? null;
    const card = cardsBySession.get(session.id);
    if (card) withoutCardNames(card, names);
    return { refusal: `${names.join(', ')} could not be read from the vault${failure === null ? '' : `: ${failure.message}`}` };
  }

  function launchDecision(session: NeedingSession, names: readonly string[]): ReturnType<typeof decideNeed> {
    const state = { ...projectState(session, currentSource() !== null), deliveredNames: new Set<string>() };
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
    const decision = decideNeed(projectState(session, currentSource() !== null, rejectedNames), names);
    raiseCard(session, [...decision.namesNeedingSource, ...decision.namesNeedingCard], reason, rejectedNames);
    const delivered = deliveredNamesFor(session);
    const notes: Record<string, string> = Object.fromEntries([...delivered].filter(([name]) => decision.statusByName[name] === 'delivered').map(([name, envFile]) => [name, deliveredNote(envFile)]));
    const isAlreadyReading = cardsBySession.get(session.id)?.phase === 'reading';
    const reading = decision.namesToRead.length === 0 || isAlreadyReading ? null : await readAndDeliver(session, decision.namesToRead);
    const results = Object.entries(decision.statusByName).map(([name, decidedStatus]) => {
      const status = reading?.statusByName[name] ?? decidedStatus;
      return { name, status, note: reading?.noteByName[name] ?? notes[name] ?? NOTE_BY_STATUS[status] };
    });
    reportAnswer(results.map((result) => result.status));
    const envFile = reading?.envFile ?? [...delivered.values()][0] ?? null;
    return { ok: true, results, envFile: results.some((result) => result.status === 'delivered') ? envFile : null };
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

  async function envFor(session: NeedingSession): Promise<AgentSecretsEnvReply> {
    const alwaysAllowedNames = Object.entries(approvalsOf(readSecrets(), session.project)).filter(([, approval]) => approval.isAllowed).map(([name]) => name);
    const readableNames = [...new Set([...alwaysAllowedNames, ...(allowedOnceNamesBySession.get(session.id) ?? []), ...deliveredNamesFor(session).keys()])].sort();
    if (readableNames.length === 0) return { ok: true, valuesByName: {}, missingNames: [] };
    const envValues = await readEnvValues(session.cwd);
    const valuesByName = Object.fromEntries(readableNames.filter((name) => (envValues[name] ?? '') !== '').map((name) => [name, envValues[name] ?? '']));
    const handedOutValues = Object.values(valuesByName);
    if (handedOutValues.length > 0) addDeliveredValues(session.id, handedOutValues);
    return { ok: true, valuesByName, missingNames: readableNames.filter((name) => !(name in valuesByName)) };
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

  function allowOnce(sessionId: string, names: readonly string[]): void {
    allowedOnceNamesBySession.set(sessionId, new Set([...(allowedOnceNamesBySession.get(sessionId) ?? []), ...names]));
  }

  async function allowAlways(project: string, names: readonly string[]): Promise<string | null> {
    const isSaved = await writeSecrets((rawSecrets) => withAllowedNames(rawSecrets, project, names));
    if (!isSaved) return 'Glimmervoid could not save the approval to config.json.';
    events.emit('approvals-changed');
    return null;
  }

  function withoutCardNames(card: RequestCard, names: readonly string[]): void {
    keepCardNames(card, card.names.filter((name) => !names.includes(name)));
    if (card.names.length === 0) {
      closeCard(card.session.id);
      return;
    }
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
    const unwritableNames = unwritableEnvNames(typedValuesByName);
    if (unwritableNames.length > 0) return `${unwritableNames.join(', ')} holds every kind of quote, so no env file reader would get it back unchanged.`;
    for (const name of missingNames) {
      const refusal = await saveTypedValue(name, typedValuesByName[name] ?? '', card.rejectedNames.includes(name));
      if (refusal !== null) return refusal;
      forgetMissingName(name);
    }
    if (missingNames.length > 0) void refreshAgeFileNames();
    return null;
  }

  async function saveTypedValue(name: string, value: string, isReplacingRejected: boolean): Promise<string | null> {
    if (isReplacingRejected) return savedReplacement(await replaceInTurn({ name, value }));
    const failure = await saveToAgeFile(name, value);
    if (failure === null) return null;
    return failure.detail === '' ? `${failure.message}.` : `${failure.message}: ${failure.detail}`;
  }

  function savedReplacement({ isSaved, refusal }: AgeFileReplacement): string | null {
    if (!isSaved) return refusal;
    if (refusal !== null) warn(`[vault] ${refusal}`);
    return null;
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
    if (choice === 'allow-once') allowOnce(session.id, names);
    const refusal = choice === 'allow-always' ? await allowAlways(session.project, names) : null;
    if (refusal !== null) return refusal;
    const launchNames = launchNamesIn(session.id, names);
    const neededNames = names.filter((name) => !launchNames.includes(name));
    if (launchNames.length > 0) void readHeldLaunch(session, launchNames);
    if (neededNames.length > 0) readOnDecision(session, neededNames);
    return null;
  }

  function refreshCards(): void {
    for (const sessionId of cardsBySession.keys()) emitCard(sessionId, []);
  }

  async function revoke({ project, name }: SecretRevoke): Promise<string | null> {
    const isSaved = await writeSecrets((rawSecrets) => withoutApproval(rawSecrets, project, name));
    if (!isSaved) return 'Glimmervoid could not save the change to config.json.';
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

  async function updateAgeFileValue(update: AgeFileUpdate): Promise<string | null> {
    return (await replaceInTurn(update)).refusal;
  }

  function replaceInTurn(update: AgeFileUpdate): Promise<AgeFileReplacement> {
    const previousUpdate = updatesByName.get(update.name) ?? Promise.resolve(null);
    const nextUpdate = previousUpdate.then(() => replaceAgeFileValue(update));
    updatesByName.set(update.name, nextUpdate);
    void nextUpdate.then(() => {
      if (updatesByName.get(update.name) === nextUpdate) updatesByName.delete(update.name);
    });
    return nextUpdate;
  }

  async function replaceAgeFileValue({ name, value }: AgeFileUpdate): Promise<AgeFileReplacement> {
    const source = currentSource();
    if (source?.manager !== 'age') return { isSaved: false, refusal: 'Glimmervoid reads secrets from 1Password, so update the item there.' };
    const newValue = value.trim();
    if (newValue === '') return { isSaved: false, refusal: `Type a value for ${name} first.` };
    if (unwritableEnvNames({ [name]: newValue }).length > 0) return { isSaved: false, refusal: `${name} holds every kind of quote, so no env file reader would get it back unchanged.` };
    const oldRead = await readSecret(source, name).catch((): ReadOutcome => ({ failure: { kind: 'unavailable', message: READER_CRASHED_MESSAGE, detail: '' } }));
    const failure = await saveToAgeFile(name, newValue);
    await refreshAgeFileNames();
    if (failure !== null) return { isSaved: false, refusal: failure.detail === '' ? `${failure.message}.` : `${failure.message}: ${failure.detail}` };
    if ('failure' in oldRead) return { isSaved: true, refusal: null };
    const written = await writtenNames.directoriesHolding(name);
    if (written === null) return { isSaved: true, refusal: `${name} was saved, but Glimmervoid could not read its record of the env files it wrote, so none was updated.` };
    const oldValueByDirectory = await oldValuesToReplace(name, oldRead.value, written);
    const directories = [...oldValueByDirectory.keys()];
    maskInDirectories(directories, newValue);
    const failedOldValueByDirectory = new Map<string, string>();
    const writeFailures: string[] = [];
    for (const directory of directories) {
      const envWrite = await writeEnvFile(directory, { [name]: newValue });
      if (envWrite.ok) continue;
      failedOldValueByDirectory.set(directory, oldValueByDirectory.get(directory) ?? oldRead.value);
      writeFailures.push(`${directory}: ${envWrite.reason}`);
    }
    failedEnvWritesByName.delete(name);
    if (writeFailures.length === 0) return { isSaved: true, refusal: null };
    failedEnvWritesByName.set(name, failedOldValueByDirectory);
    return { isSaved: true, refusal: `${name} was saved, but these env files still hold the old value: ${writeFailures.join('; ')}` };
  }

  async function oldValuesToReplace(name: string, oldValue: string, written: readonly WrittenDirectory[]): Promise<Map<string, string>> {
    const oldValueByDirectory = new Map((await directoriesStillHolding(name, oldValue, written)).map((directory) => [directory, oldValue]));
    for (const [directory, failedOldValue] of failedEnvWritesByName.get(name) ?? []) {
      const stillHolding = await directoriesStillHolding(name, failedOldValue, written.filter((entry) => entry.directory === directory));
      if (stillHolding.length > 0 && !oldValueByDirectory.has(directory)) oldValueByDirectory.set(directory, failedOldValue);
    }
    return oldValueByDirectory;
  }

  async function directoriesStillHolding(name: string, oldValue: string, written: readonly WrittenDirectory[]): Promise<string[]> {
    const directories: string[] = [];
    for (const { directory, project } of written) {
      if (project !== null && approvalsOf(readSecrets(), project)[name]?.isAllowed === false) continue;
      const envValues = await readEnvValues(directory).catch((): Record<string, string> => ({}));
      if (envValues[name] === oldValue) directories.push(directory);
    }
    return directories;
  }

  function maskInDirectories(directories: readonly string[], value: string): void {
    const sessionIds = new Set([...seededSessionsById.values()].filter((session) => directories.includes(path.resolve(session.cwd))).map((session) => session.id));
    for (const [sessionId, deliveries] of deliveriesBySession) {
      if ([...deliveries.values()].some(({ cwd }) => directories.includes(path.resolve(cwd)))) sessionIds.add(sessionId);
    }
    for (const sessionId of sessionIds) addDeliveredValues(sessionId, [value]);
  }

  function deliveredValuesOf(sessionId: string): string[] {
    return [...(deliveredValuesBySession.get(sessionId) ?? [])];
  }

  function forgetSession(sessionId: string): void {
    deliveriesBySession.delete(sessionId);
    deliveredValuesBySession.delete(sessionId);
    seededSessionsById.delete(sessionId);
    allowedOnceNamesBySession.delete(sessionId);
    settleLaunchHold(sessionId, { refusal: 'the session ended' });
    wakeHeldWaiters(sessionId, 'session-ended');
    closeCard(sessionId);
  }

  return { events, need, needWithin, holdForLaunch, deniedLaunchNames, envFor, decide, revoke, requestsSnapshot, approvalsMessage, removeAgeFileName, updateAgeFileValue, forgetSession, refreshCards, deliveredValuesOf, seedMasks };
}

type SecretsBroker = ReturnType<typeof createSecretsBroker>;

export { createSecretsBroker };
export type { SecretsBroker };
