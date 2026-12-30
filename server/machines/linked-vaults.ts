import { once } from 'node:events';

import { MACHINE_VAULT_CARD_ROUTE } from '../../shared/contracts/machines.ts';
import type { MachineView, VaultAsk, VaultCardNotice, VaultReply } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { readableLaunchSecrets, settledValuesOf } from '../secrets/launch-secrets.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { ChildMachines } from './child-machines.ts';
import { linkedProjectKey, machineIdOfProjectKey } from './core/linked-project-key.ts';
import { createLinkedAsks, refused } from './linked-asks.ts';

const LISTING_WAIT_MS = 5000;
const NOTICE_TIMEOUT_MS = 10_000;

type CardChange = { sessionId: string; card: object | null; newNames: string[] };
type SessionAsk = Extract<VaultAsk, { session: object }>;

interface LinkedVaultsOptions {
  machines: Pick<ChildMachines, 'events' | 'views' | 'ask'>;
  broker: SecretsBroker;
  ownStoreId: () => Promise<string | null>;
  isSessionOf: (machineId: string, sessionId: string) => boolean;
  listingWaitMs?: number;
}

function createReplies({ machines, broker, ownStoreId, isSessionOf, listingWaitMs = LISTING_WAIT_MS }: LinkedVaultsOptions, machineIdBySessionId: Map<string, string>) {
  async function isListedSoon(machineId: string, sessionId: string): Promise<boolean> {
    const deadline = AbortSignal.timeout(listingWaitMs);
    while (!isSessionOf(machineId, sessionId) && !deadline.aborted) await once(machines.events, 'change', { signal: deadline }).catch(() => null);
    return isSessionOf(machineId, sessionId);
  }

  async function replyForSession(machineId: string, ask: SessionAsk): Promise<VaultReply> {
    if (!await isListedSoon(machineId, ask.session.id)) return refused('the main machine does not list this session as one of this machine');
    machineIdBySessionId.set(ask.session.id, machineId);
    const session = { id: ask.session.id, project: linkedProjectKey(machineId, ask.session.project), cwd: ask.session.project };
    if (ask.kind === 'need') return { kind: 'need', reply: await broker.needWithin(session, ask.names, ask.reason, ask.waitMs, ask.rejected) };
    if (ask.kind === 'env') return { kind: 'env', reply: await broker.envFor(session, ask.only) };
    return { kind: 'launch', valuesByName: { ...await settledValuesOf(await readableLaunchSecrets(session, ask.names, broker)) } };
  }

  async function replyToMove(machineId: string, { name, value, storeId }: Extract<VaultAsk, { kind: 'move' }>): Promise<VaultReply> {
    if (await ownStoreId() === storeId) return refused('both machines use the same vault file');
    const isHeld = await broker.takeValue(name, value);
    console.log(`[vault] ${machineId} offered its value of ${name}: ${isHeld ? 'this vault holds it' : 'not taken'}`);
    return { kind: 'move', isHeld };
  }

  function openCardSessionIds(machineId: string): string[] {
    return Object.keys(broker.requestsSnapshot()).filter((sessionId) => machineIdBySessionId.get(sessionId) === machineId);
  }

  return async function replyTo(machineId: string, ask: VaultAsk | null): Promise<VaultReply> {
    try {
      if (ask === null) return refused('the main machine does not know this kind of request. Update Glimmervoid there');
      if (ask.kind === 'cards') return { kind: 'cards', sessionIds: openCardSessionIds(machineId) };
      return ask.kind === 'move' ? await replyToMove(machineId, ask) : await replyForSession(machineId, ask);
    } catch (error) {
      console.warn(`[vault] a request of ${machineId} failed: ${errorMessage(error)}`);
      return refused('the main machine could not answer. Its server log says why');
    }
  };
}

function createCardNotices(machines: Pick<ChildMachines, 'ask'>) {
  const lastNoticeByMachineId = new Map<string, Promise<unknown>>();
  return {
    send: (machineId: string, notice: VaultCardNotice): void => {
      const sendNotice = () => machines.ask(machineId, MACHINE_VAULT_CARD_ROUTE, notice, NOTICE_TIMEOUT_MS);
      lastNoticeByMachineId.set(machineId, (lastNoticeByMachineId.get(machineId) ?? Promise.resolve()).then(sendNotice, sendNotice));
    },
    forget: (machineId: string): void => { lastNoticeByMachineId.delete(machineId); },
  };
}

function dropApprovalsOfUnlinked({ machines, broker }: Pick<LinkedVaultsOptions, 'machines' | 'broker'>): void {
  const linkedIds = new Set(machines.views().map(({ entry }) => entry.id));
  broker.dropApprovals((project) => {
    const machineId = machineIdOfProjectKey(project);
    return machineId !== null && !linkedIds.has(machineId);
  }).catch((error: unknown) => console.warn(`[vault] approvals of a machine that is no longer linked could not be removed: ${errorMessage(error)}`));
}

function createLinkedVaults(options: LinkedVaultsOptions): void {
  const { machines, broker, isSessionOf } = options;
  const machineIdBySessionId = new Map<string, string>();
  const takeAsk = createLinkedAsks({ machines, replyTo: createReplies(options, machineIdBySessionId) });
  const cardNotices = createCardNotices(machines);

  function forgetSessions(machineId: string, isGone: (sessionId: string) => boolean): void {
    for (const [sessionId, ownerId] of machineIdBySessionId) {
      if (ownerId !== machineId || !isGone(sessionId)) continue;
      broker.forgetSession(sessionId);
      machineIdBySessionId.delete(sessionId);
    }
  }

  machines.events.on('vaultFrame', (machineId, frame) => {
    takeAsk(machineId, frame).catch((error: unknown) => console.warn(`[vault] ${machineId} did not get an answer: ${errorMessage(error)}`));
  });
  machines.events.on('change', (view: MachineView) => {
    if (view.state === 'connected' && !view.isPartial) forgetSessions(view.entry.id, (sessionId) => !isSessionOf(view.entry.id, sessionId));
  });
  machines.events.on('removed', (machineId) => {
    forgetSessions(machineId, () => true);
    cardNotices.forget(machineId);
    dropApprovalsOfUnlinked(options);
  });
  broker.events.on('card-changed', ({ sessionId, card, newNames }: CardChange) => {
    const machineId = machineIdBySessionId.get(sessionId);
    if (machineId === undefined || (card !== null && newNames.length === 0)) return;
    cardNotices.send(machineId, { sessionId, newNames, isOpen: card !== null });
  });
  dropApprovalsOfUnlinked(options);
}

export { createLinkedVaults };
