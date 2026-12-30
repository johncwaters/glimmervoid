import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { z } from 'zod';

import { clock } from '../../shared/clock.ts';
import { LinkedHomeId, MachineVaultFrame, VaultReply } from '../../shared/contracts/machines.ts';
import type { VaultAnswer, VaultAsk, VaultCardNotice } from '../../shared/contracts/machines.ts';
import { isPackVaultName } from '../../shared/contracts/secrets.ts';
import type { AgentNeedReply } from '../../shared/contracts/secrets.ts';
import { errorMessage } from '../../shared/text.ts';
import { VAULT_HOME_FILENAME } from '../core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from '../machines/config-owned-store.ts';
import { isSameHome } from '../machines/linked-home-requests.ts';
import type { LinkedHome } from '../machines/linked-home-requests.ts';
import type { ReadOutcome } from './core/fnox-core.ts';
import type { SecretsBroker } from './secrets-broker.ts';

const OWN_RECORD_NAME = 'vault-home';
const ASK_ROUND_MS = 5000;
const AWAY_ROUND_LIMIT = 2;
const ANSWER_ROUND_LIMIT = 24;
const HOME_AWAY_ERROR = 'the vault is on the main machine, which is not connected to this one or runs an older Glimmervoid. Ask again once it is back. If the two are no longer linked, the operator revokes its pairing here with glimmervoid pair';
const HOME_SILENT_ERROR = 'the main machine is connected but did not answer. Ask again';
const UNSENDABLE_ERROR = 'the main machine would not take this request: a name or value in it is too long or not valid';

type SessionSecrets = Pick<SecretsBroker, 'needWithin' | 'envFor' | 'holdForLaunch' | 'deniedLaunchNames' | 'isAsking'>;

interface OwnAgeFile {
  storedNames(): Promise<string[]>;
  read(name: string): Promise<ReadOutcome>;
  recipient(): Promise<string | null>;
}

interface HomeVaultOptions {
  configPath: string;
  ownBroker: SessionSecrets & Pick<SecretsBroker, 'noteDelivered' | 'handOverCards' | 'removeValueIfHolding'>;
  ownAgeFile: OwnAgeFile;
  hasLinkedMachines: () => boolean;
  isDeviceTrusted: (deviceId: string) => boolean;
  isVaultHomeConnected: (home: LinkedHome) => boolean;
  sendToHome: (home: LinkedHome, frame: MachineVaultFrame) => void;
  alertSession: (sessionId: string, names: readonly string[]) => void;
  askRoundMs?: number;
}

type HomeVault = SessionSecrets & {
  homeJoined(home: LinkedHome): void;
  takeAnswer(home: LinkedHome, answer: VaultAnswer): void;
  noteCard(home: LinkedHome, notice: VaultCardNotice): void;
};

const VaultHome = z.strictObject({ homeId: LinkedHomeId, deviceId: z.string().min(1) });

function createHomeRecord({ configPath, hasLinkedMachines, isDeviceTrusted }: Pick<HomeVaultOptions, 'configPath' | 'hasLinkedMachines' | 'isDeviceTrusted'>) {
  const store = createConfigOwnedStore({ configPath, stateName: VAULT_HOME_FILENAME, recordSchema: VaultHome });
  let saved = store.recordOf(store.readSync() ?? {}, OWN_RECORD_NAME);
  const current = (): LinkedHome | null => (saved !== null && !hasLinkedMachines() && isDeviceTrusted(saved.deviceId) ? saved : null);

  function take(home: LinkedHome): boolean {
    if (hasLinkedMachines()) {
      console.warn('[vault] another Glimmervoid linked this machine, which links machines itself, so it keeps its own vault');
      return false;
    }
    const known = current();
    if (known !== null && !isSameHome(known, home)) {
      console.warn('[vault] a second Glimmervoid linked this machine; secrets still come from the first one until its pairing here is revoked');
      return false;
    }
    if (known?.homeId === home.homeId && known.deviceId === home.deviceId) return true;
    saved = { homeId: home.homeId, deviceId: home.deviceId };
    if (!store.save(OWN_RECORD_NAME, saved)) console.warn(`[vault] ${store.filePath} could not be written, so this machine uses its own vault after a restart until the main machine connects`);
    return true;
  }

  return { current, take };
}

function answerRoundLimitOf(request: VaultAsk): number {
  if (request.kind === 'launch') return Number.POSITIVE_INFINITY;
  return ANSWER_ROUND_LIMIT + (request.kind === 'need' ? Math.ceil(request.waitMs / ASK_ROUND_MS) : 0);
}

function createHomeAsks({ isVaultHomeConnected, sendToHome, askRoundMs = ASK_ROUND_MS }: Pick<HomeVaultOptions, 'isVaultHomeConnected' | 'sendToHome' | 'askRoundMs'>, currentHome: () => LinkedHome | null) {
  const answers = new EventEmitter<Record<string, [VaultReply]>>();
  const openFrameById = new Map<string, MachineVaultFrame>();

  async function sendUntilAnswered(frame: MachineVaultFrame): Promise<VaultReply> {
    let awayRounds = 0;
    for (let round = 0; round < answerRoundLimitOf(frame.ask); round += 1) {
      const home = currentHome();
      if (home === null || awayRounds >= AWAY_ROUND_LIMIT) return { kind: 'refused', error: HOME_AWAY_ERROR };
      const answered: Promise<unknown[]> = once(answers, frame.askId, { signal: AbortSignal.timeout(askRoundMs) }).catch(() => []);
      sendToHome(home, frame);
      const [answer] = await answered;
      if (answer !== undefined) return VaultReply.parse(answer);
      awayRounds = isVaultHomeConnected(home) ? 0 : awayRounds + 1;
    }
    return { kind: 'refused', error: HOME_SILENT_ERROR };
  }

  async function ask(request: VaultAsk): Promise<VaultReply> {
    const askId = randomUUID();
    const frame: MachineVaultFrame = { type: 'vault-ask', askId, ask: request };
    if (!MachineVaultFrame.safeParse(frame).success) return { kind: 'refused', error: UNSENDABLE_ERROR };
    openFrameById.set(askId, frame);
    try {
      return await sendUntilAnswered(frame);
    } finally {
      openFrameById.delete(askId);
    }
  }

  return {
    ask,
    sendOpenAsks: (home: LinkedHome): void => { for (const frame of openFrameById.values()) sendToHome(home, frame); },
    settle: ({ askId, reply }: VaultAnswer): void => { answers.emit(askId, reply); },
  };
}

function refusedNeed(names: readonly string[], error: string): AgentNeedReply {
  return { ok: true, results: names.map((name) => ({ name, status: 'failed', note: error })), envFile: null };
}

function refusalOf(reply: VaultReply): string {
  return reply.kind === 'refused' ? reply.error : 'the main machine sent another answer than the one asked for. Update Glimmervoid on both machines';
}

function createValueMove({ ownAgeFile, ownBroker, ask }: Pick<HomeVaultOptions, 'ownAgeFile' | 'ownBroker'> & { ask: (request: VaultAsk) => Promise<VaultReply> }) {
  let isMoving = false;

  async function ownValueOf(name: string): Promise<string | null> {
    const reading = await ownAgeFile.read(name);
    return 'value' in reading ? reading.value : null;
  }

  async function moveValue(storeId: string, name: string): Promise<void> {
    const value = await ownValueOf(name);
    if (value === null) return console.warn(`[vault] ${name} stays in the vault of this machine: it could not be read`);
    const reply = await ask({ kind: 'move', name, value, storeId });
    if (reply.kind !== 'move') return console.warn(`[vault] ${name} stays in the vault of this machine: ${refusalOf(reply)}`);
    if (!reply.isHeld) return console.warn(`[vault] ${name} stays in the vault of this machine: the main machine holds another value for it or could not save it, and agents here get the value from there`);
    const refusal = await ownBroker.removeValueIfHolding(name, value);
    console.log(refusal === null ? `[vault] moved ${name} to the vault of the main machine` : `[vault] ${name} is in the vault of the main machine, but its copy here stays: ${refusal}`);
  }

  async function moveAll(): Promise<void> {
    if (isMoving) return;
    isMoving = true;
    try {
      const storeId = await ownAgeFile.recipient();
      if (storeId === null) return;
      const names = await ownAgeFile.storedNames();
      for (const name of names.filter((storedName) => !isPackVaultName(storedName))) await moveValue(storeId, name);
    } finally {
      isMoving = false;
    }
  }

  return () => { moveAll().catch((error: unknown) => console.warn(`[vault] could not move the values of this machine to the main machine: ${errorMessage(error)}`)); };
}

function createOpenCards(ask: (request: VaultAsk) => Promise<VaultReply>) {
  const askingSessionIds = new Set<string>();
  let isReading = false;

  async function readOpenCards(): Promise<void> {
    if (isReading) return;
    isReading = true;
    try {
      const knownIds = [...askingSessionIds];
      const reply = await ask({ kind: 'cards' });
      if (reply.kind !== 'cards') return;
      for (const sessionId of knownIds) askingSessionIds.delete(sessionId);
      for (const sessionId of reply.sessionIds) askingSessionIds.add(sessionId);
    } finally {
      isReading = false;
    }
  }

  function refresh(): void {
    readOpenCards().catch((error: unknown) => console.warn(`[vault] could not read which requests are open on the main machine: ${errorMessage(error)}`));
  }

  return {
    refresh,
    has: (sessionId: string): boolean => {
      if (!askingSessionIds.has(sessionId)) return false;
      refresh();
      return true;
    },
    note: (sessionId: string, isOpen: boolean): void => {
      if (isOpen) askingSessionIds.add(sessionId);
      if (!isOpen) askingSessionIds.delete(sessionId);
    },
  };
}

function createHomeRequests(ask: (request: VaultAsk) => Promise<VaultReply>, ownBroker: HomeVaultOptions['ownBroker']) {
  async function need(...[{ id, project }, names, reason, waitMs, rejectedNames = []]: Parameters<SessionSecrets['needWithin']>): Promise<AgentNeedReply> {
    const reply = await ask({ kind: 'need', session: { id, project }, names: [...names], reason, waitMs, rejected: [...rejectedNames] });
    return reply.kind === 'need' ? reply.reply : refusedNeed(names, refusalOf(reply));
  }

  async function env(...[{ id, project }, only]: Parameters<SessionSecrets['envFor']>): ReturnType<SessionSecrets['envFor']> {
    const reply = await ask({ kind: 'env', session: { id, project }, only: [...only] });
    if (reply.kind !== 'env') return { ok: true, commandStatus: 'failed', valuesByName: {}, missingNames: [...only] };
    ownBroker.noteDelivered(id, Object.values(reply.reply.valuesByName));
    return reply.reply;
  }

  async function launch(...[{ id, project }, names]: Parameters<SessionSecrets['holdForLaunch']>): Promise<{ valuesByName: Record<string, string> } | { refusal: string }> {
    const reply = await ask({ kind: 'launch', session: { id, project }, names: [...names] });
    if (reply.kind !== 'launch') return { refusal: refusalOf(reply) };
    ownBroker.noteDelivered(id, Object.values(reply.valuesByName));
    return { valuesByName: reply.valuesByName };
  }

  function takeOverOwnCards(): void {
    for (const { session, names, reason, rejectedNames } of ownBroker.handOverCards()) {
      if (names.length === 0) continue;
      need(session, names, reason, 0, rejectedNames).catch((error: unknown) => console.warn(`[vault] the main machine did not take over an open request: ${errorMessage(error)}`));
    }
  }

  return { need, env, launch, takeOverOwnCards };
}

function createSessionSecrets({ ownBroker, atHome, isHomeSet, openCards }: { ownBroker: HomeVaultOptions['ownBroker']; atHome: ReturnType<typeof createHomeRequests>; isHomeSet: () => boolean; openCards: Pick<ReturnType<typeof createOpenCards>, 'has'> }): SessionSecrets {
  return {
    needWithin: async (session, names, reason, waitMs, rejectedNames = []) => {
      if (isHomeSet()) return atHome.need(session, names, reason, waitMs, rejectedNames);
      const askedAtMs = clock.nowMs();
      const ownReply = await ownBroker.needWithin(session, names, reason, waitMs, rejectedNames);
      if (!isHomeSet() || !ownReply.results.some(({ status }) => status === 'pending')) return ownReply;
      atHome.takeOverOwnCards();
      return atHome.need(session, names, reason, Math.max(0, waitMs - (clock.nowMs() - askedAtMs)));
    },
    envFor: async (session, only) => (isHomeSet() ? atHome.env(session, only) : ownBroker.envFor(session, only)),
    holdForLaunch: async (session, names, reason) => {
      if (isHomeSet()) return { held: atHome.launch(session, names, reason) };
      const ownHold = await ownBroker.holdForLaunch(session, names, reason);
      if (!('held' in ownHold)) return ownHold;
      if (isHomeSet()) atHome.takeOverOwnCards();
      return { held: ownHold.held.then((outcome) => ('refusal' in outcome && isHomeSet() ? atHome.launch(session, names, reason) : outcome)) };
    },
    deniedLaunchNames: (session, names) => (isHomeSet() ? [] : ownBroker.deniedLaunchNames(session, names)),
    isAsking: (sessionId) => (isHomeSet() ? openCards.has(sessionId) : ownBroker.isAsking(sessionId)),
  };
}

function createHomeVault({ ownBroker, ownAgeFile, alertSession, ...options }: HomeVaultOptions): HomeVault {
  const homeRecord = createHomeRecord(options);
  const { ask, sendOpenAsks, settle } = createHomeAsks(options, homeRecord.current);
  const atHome = createHomeRequests(ask, ownBroker);
  const moveOwnValues = createValueMove({ ownAgeFile, ownBroker, ask });
  const openCards = createOpenCards(ask);
  const isVaultHome = (home: LinkedHome): boolean => {
    const current = homeRecord.current();
    return current !== null && isSameHome(current, home);
  };

  return {
    ...createSessionSecrets({ ownBroker, atHome, isHomeSet: () => homeRecord.current() !== null, openCards }),
    homeJoined: (home) => {
      if (!homeRecord.take(home)) return;
      sendOpenAsks(home);
      atHome.takeOverOwnCards();
      openCards.refresh();
      moveOwnValues();
    },
    takeAnswer: (home, answer) => { if (isVaultHome(home)) settle(answer); },
    noteCard: (home, { sessionId, newNames, isOpen }) => {
      if (!isVaultHome(home)) return;
      openCards.note(sessionId, isOpen);
      if (newNames.length > 0) alertSession(sessionId, newNames);
    },
  };
}

export { createHomeVault };
export type { HomeVault, HomeVaultOptions, OwnAgeFile };
