import { EventEmitter } from 'node:events';

import { LINKED_MACHINES_MAX, MachineEntry } from '../../shared/contracts/machines.ts';
import type { MachineLinkBackOutcome, MachineLinkBackReply, MachineLinkBackRequest, MachinePairingOffer } from '../../shared/contracts/machine-link-back.ts';
import type { MachineAddRequest, MachineView } from '../../shared/contracts/machines.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import { ABORT_CONFIG_SAVE } from '../config-store.ts';
import { PAIR_PATH_PREFIX } from '../core/request-trust.ts';
import { machineIdFromName } from './core/machine-link-core.ts';
import { createHandLinks } from './hand-links.ts';
import type { HandLinks } from './hand-links.ts';
import { createHomeIdentity } from './home-identity.ts';
import { createLinkBackRequester, createLinkBackRecords } from './link-back.ts';
import type { LinkBackGrants, LinkBackRecords } from './link-back.ts';
import { redeemPairing } from './machine-client.ts';
import { createMachineCredentials } from './machine-credentials.ts';
import type { MachineCredentials } from './machine-credentials.ts';
import { waitForView } from './link-waits.ts';
import type { MachineFrameAccess } from './machine-link.ts';
import { createMachineLinks } from './machine-links.ts';
import type { MachineLinks } from './machine-links.ts';
import { createMachinePower } from './machine-power.ts';
import type { MachinePower } from './machine-power.ts';
import { createMachineSleepRecord } from './machine-sleep-record.ts';
import type { MachineSleepRecord } from './machine-sleep-record.ts';

const PAIRING_LINK_PATH = new RegExp(`^${PAIR_PATH_PREFIX}([^/]+)/?$`);

type MachineOutcome = { ok: true; machine: MachineView; linkBack?: MachineLinkBackOutcome } | { ok: false; error: string };

interface MachineRegistry {
  add(request: MachineAddRequest): Promise<MachineOutcome>;
  acceptLinkBack(request: MachineLinkBackRequest): Promise<MachineLinkBackReply>;
  isLinkBack(machineId: string): boolean;
  remove(name: string): Promise<MachineOutcome>;
  readonly events: MachineLinks['events'];
  list(): MachineView[];
  outboundEntryOf(machineId: string): MachineEntry | null;
  ensureUp: MachinePower['ensureUp'];
  noteUse: MachinePower['noteUse'];
  homeId: () => string;
  frameAccess(machineId: string): MachineFrameAccess | null;
  acceptHand: HandLinks['acceptHand'];
  hasHand: HandLinks['hasHand'];
  askHand: HandLinks['ask'];
  uploadBundleToHand: HandLinks['uploadBundle'];
  handDeviceIdOf: HandLinks['deviceIdOf'];
  handLocalAgentsOf: HandLinks['localAgentsOf'];
  handLocalLoginAgentsOf: HandLinks['localLoginAgentsOf'];
  closeUntrusted(): void;
  applyConfig(config: Pick<GlimmervoidConfig, 'machines'>): void;
  stop(): void;
}

type MachineConfigStore = Pick<ConfigStore, 'config' | 'configPath' | 'saveAsync' | 'lastSaveFailureReason'>;

interface MachineRegistryOptions {
  configStore: MachineConfigStore;
  ownBuild: string;
  hasOpenView: (machineId: string) => boolean;
  isDeviceTrusted?: (deviceId: string) => boolean;
  linkBackGrants?: LinkBackGrants | null;
}

function machineAddressOf(address: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  const parsed = URL.parse(withScheme);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  return parsed.origin;
}

function pairingTokenOf(pairingLink: string): string | null {
  const parsed = URL.parse(pairingLink);
  return parsed === null ? null : PAIRING_LINK_PATH.exec(parsed.pathname)?.[1] ?? null;
}

function isNameTaken(saved: readonly MachineEntry[], entry: MachineEntry): boolean {
  return saved.some((other) => other.id === entry.id || other.name === entry.name);
}

function readAddRequest({ name, address, pairingLink }: MachinePairingOffer): { ok: true; entry: MachineEntry; pairingToken: string } | { ok: false; error: string } {
  const url = machineAddressOf(address);
  if (url === null) return { ok: false, error: `${address} is not an address. Give the machine's remote address, such as https://desktop.example.ts.net` };
  const pairingToken = pairingTokenOf(pairingLink);
  if (pairingToken === null) return { ok: false, error: 'That is not a pairing link. Run glimmervoid pair on the other machine and give the whole link it prints.' };
  const entry = MachineEntry.safeParse({ id: machineIdFromName(name), name, url });
  if (!entry.success) return { ok: false, error: 'A machine name is 1 to 40 characters with at least one letter or digit from a to z or 0 to 9' };
  return { ok: true, entry: entry.data, pairingToken };
}

function missingRemoveError(name: string, handLinks: HandLinks): string {
  const hand = handLinks.handByNameOrId(name);
  if (hand !== null) return `${hand.name} dialed in from another machine; disconnect it by revoking its pairing: glimmervoid pair --revoke ${hand.deviceId}`;
  return `No machine named ${name} is linked. glimmervoid machine list shows them.`;
}

function mergeRegistryEvents(links: MachineLinks, handLinks: HandLinks): MachineLinks['events'] {
  const events: MachineLinks['events'] = new EventEmitter();
  links.events.on('change', (view, frame) => { events.emit('change', view, frame); });
  links.events.on('childFrame', (machineId, frame) => { events.emit('childFrame', machineId, frame); });
  links.events.on('vaultFrame', (machineId, frame) => { events.emit('vaultFrame', machineId, frame); });
  links.events.on('removed', (machineId) => { events.emit('removed', machineId); });
  links.events.on('started', (link) => { events.emit('started', link); });
  links.events.on('stopped', (machineId) => { events.emit('stopped', machineId); });
  handLinks.events.on('change', (view, frame) => { events.emit('change', view, frame); });
  handLinks.events.on('childFrame', (machineId, frame) => { events.emit('childFrame', machineId, frame); });
  handLinks.events.on('removed', (machineId) => { events.emit('removed', machineId); });
  handLinks.events.on('trustChanged', () => { events.emit('trustChanged'); });
  return events;
}

function handConflictReason(saved: readonly MachineEntry[], entry: MachineEntry, handLinks: HandLinks): string | null {
  if (handLinks.hasNameOrId(entry.id, entry.name)) return `a dialed-in hand named ${entry.name} connected while it was being added`;
  if (saved.length + handLinks.count() >= LINKED_MACHINES_MAX) return `${LINKED_MACHINES_MAX} machines are already linked`;
  return null;
}

async function saveConfigEntries(configStore: MachineConfigStore, changeEntries: (saved: MachineEntry[]) => MachineEntry[] | null): Promise<string | null> {
  let isUnchanged = false;
  const saved = await configStore.saveAsync((config) => {
    const changedEntries = changeEntries(config.machines ?? []);
    isUnchanged = changedEntries === null;
    if (changedEntries === null) return ABORT_CONFIG_SAVE;
    config.machines = changedEntries;
    return undefined;
  });
  if (saved === null) return isUnchanged ? 'that change is already in config.json' : `config.json was not saved: ${configStore.lastSaveFailureReason() ?? 'the server log says why'}`;
  configStore.config.machines = saved.machines;
  return null;
}

type ConnectPaired = (entry: MachineEntry) => Promise<MachineOutcome>;

function createPairedConnector({ configStore, links, handLinks, sleepRecord }: { configStore: MachineConfigStore; links: MachineLinks; handLinks: HandLinks; sleepRecord: MachineSleepRecord }): ConnectPaired {
  return async (entry) => {
    links.stopLink(entry.id);
    sleepRecord.forget(entry.id);
    const entries = configStore.config.machines ?? [];
    handLinks.reconcileConfigured(entries);
    links.reconcile(entries);
    const link = links.linkOf(entry.id);
    if (link === undefined) return { ok: false, error: `${entry.name} was removed while it was being added` };
    await waitForView(link, ({ state }) => state !== 'connecting');
    return { ok: true, machine: link.view() };
  };
}

function createMachineChanges({ configStore, credentials, links, handLinks, connectPaired, linkBackRecords }: { configStore: MachineConfigStore; credentials: MachineCredentials; links: MachineLinks; handLinks: HandLinks; connectPaired: ConnectPaired; linkBackRecords: LinkBackRecords }) {
  const entries = (): MachineEntry[] => configStore.config.machines ?? [];

  async function storePairedMachine(entry: MachineEntry, deviceCookie: string): Promise<string | null> {
    let conflictReason: string | null = null;
    const saveProblem = await saveConfigEntries(configStore, (saved) => {
      if (isNameTaken(saved, entry)) return null;
      conflictReason = handConflictReason(saved, entry, handLinks);
      return conflictReason === null ? [...saved, entry] : null;
    });
    if (conflictReason !== null || saveProblem !== null) return conflictReason ?? saveProblem;
    if (credentials.save(entry.id, deviceCookie)) return null;
    await saveConfigEntries(configStore, (saved) => saved.filter((other) => other.id !== entry.id));
    return 'its credential could not be written';
  }

  async function addMachine(request: MachinePairingOffer, { isLinkBack }: { isLinkBack: boolean }): Promise<MachineOutcome> {
    const requested = readAddRequest(request);
    if (!requested.ok) return requested;
    const { entry, pairingToken } = requested;
    if (isNameTaken(entries(), entry) || handLinks.hasNameOrId(entry.id, entry.name)) return { ok: false, error: `A machine named ${entry.name} is already linked. Remove it first or pick another name.` };
    if (entries().length + handLinks.count() >= LINKED_MACHINES_MAX) return { ok: false, error: `${LINKED_MACHINES_MAX} machines are already linked, the most one Glimmervoid holds. Remove one first.` };
    const stored = await credentials.read(entry.id);
    if (!stored.ok) return { ok: false, error: `${entry.name} ${stored.problem}` };
    const redeemed = await redeemPairing(entry.url, pairingToken);
    if (!redeemed.ok) return { ok: false, error: `${entry.name} ${redeemed.problem}` };
    if (links.isStopped()) return { ok: false, error: 'Glimmervoid is shutting down. Try again with a new pairing link.' };
    linkBackRecords.drop(entry.id);
    if (isLinkBack) linkBackRecords.markLinkBack(entry.id);
    const storeProblem = await storePairedMachine(entry, redeemed.deviceCookie);
    if (storeProblem !== null) linkBackRecords.drop(entry.id);
    if (storeProblem !== null) return { ok: false, error: `${entry.name} was not added: ${storeProblem}. The pairing link is used up, so run glimmervoid pair there for a new one.` };
    return connectPaired(entry);
  }

  async function removeMachine(name: string): Promise<MachineOutcome> {
    const entry = entries().find((candidate) => candidate.name === name) ?? entries().find((candidate) => candidate.id === name);
    const link = entry === undefined ? undefined : links.linkOf(entry.id);
    if (entry === undefined || link === undefined) return { ok: false, error: missingRemoveError(name, handLinks) };
    const removedView = link.view();
    const stored = await credentials.read(entry.id);
    if (!stored.ok) return { ok: false, error: `${name} was not removed: it ${stored.problem}` };
    const saveProblem = await saveConfigEntries(configStore, (saved) => saved.filter((other) => other.id !== entry.id));
    if (saveProblem !== null) return { ok: false, error: `${name} was not removed: ${saveProblem}` };
    if (!credentials.forget(entry.id)) console.warn(`[machines] ${name} was removed, but its credential could not be deleted yet; the next start deletes it`);
    links.reconcile(entries());
    return { ok: true, machine: removedView };
  }

  return { addMachine, removeMachine };
}

type AddMachine = (request: MachinePairingOffer, options: { isLinkBack: boolean }) => Promise<MachineOutcome>;

function createLinkBackAcceptance({ configStore, credentials, connectPaired, addMachine, linkBackRecords, isBeingAdded }: { configStore: MachineConfigStore; credentials: MachineCredentials; connectPaired: ConnectPaired; addMachine: AddMachine; linkBackRecords: LinkBackRecords; isBeingAdded: (url: string) => boolean }) {
  async function renewPairing(entry: MachineEntry, offer: MachinePairingOffer): Promise<MachineOutcome> {
    const pairingToken = pairingTokenOf(offer.pairingLink);
    if (pairingToken === null) return { ok: false, error: 'the offered pairing link is not one' };
    const redeemed = await redeemPairing(entry.url, pairingToken);
    if (!redeemed.ok) return { ok: false, error: `${entry.name} ${redeemed.problem}` };
    if (!credentials.save(entry.id, redeemed.deviceCookie)) return { ok: false, error: `the new pairing of ${entry.name} could not be written` };
    return connectPaired(entry);
  }

  async function findCaller({ activeDeviceIds, endedDeviceIds, offer }: MachineLinkBackRequest): Promise<{ entry: MachineEntry; isPairingActive: boolean } | null> {
    const offeredUrl = offer === undefined ? null : machineAddressOf(offer.address);
    let endedEntry: MachineEntry | null = null;
    for (const entry of configStore.config.machines ?? []) {
      const stored = await credentials.read(entry.id);
      const deviceId = (stored.ok ? stored.deviceCookie : null)?.split('.')[0] ?? '';
      if (activeDeviceIds.includes(deviceId)) return { entry, isPairingActive: true };
      if (endedDeviceIds.includes(deviceId) || machineAddressOf(entry.url) === offeredUrl) endedEntry = entry;
    }
    return endedEntry === null ? null : { entry: endedEntry, isPairingActive: false };
  }

  async function acceptLinkBack(request: MachineLinkBackRequest): Promise<MachineLinkBackReply> {
    const caller = await findCaller(request);
    const isFirstLinker = caller !== null && !linkBackRecords.isLinkBack(caller.entry.id) && !isBeingAdded(caller.entry.url);
    if (caller?.isPairingActive) return { isLinked: true, isFirstLinker, problem: null };
    const { offer } = request;
    if (offer === undefined) return { isLinked: false, isFirstLinker, problem: null };
    const linked = caller === null ? await addMachine(offer, { isLinkBack: true }) : await renewPairing(caller.entry, offer);
    return { isLinked: linked.ok, isFirstLinker, problem: linked.ok ? null : linked.error };
  }

  return acceptLinkBack;
}

type AfterLastChange = <Outcome>(change: () => Promise<Outcome>) => Promise<Outcome>;

function createChangeQueue(): AfterLastChange {
  let lastChange: Promise<unknown> = Promise.resolve();
  return (change) => {
    const nextChange = lastChange.then(change, change);
    lastChange = nextChange;
    return nextChange;
  };
}

function createTwoWayAdd({ addMachine, afterLastChange, requestLinkBack }: { addMachine: AddMachine; afterLastChange: AfterLastChange; requestLinkBack: ReturnType<typeof createLinkBackRequester> }) {
  const urlsBeingAdded = new Set<string | null>();

  async function addBothWays({ isOneWay = false, ...request }: MachineAddRequest): Promise<MachineOutcome> {
    const url = machineAddressOf(request.address);
    urlsBeingAdded.add(url);
    try {
      const added = await afterLastChange(() => addMachine(request, { isLinkBack: false }));
      if (!added.ok) return added;
      const linkBack = await requestLinkBack(added.machine, { isOneWay });
      return isOneWay ? added : { ...added, linkBack };
    } finally {
      urlsBeingAdded.delete(url);
    }
  }

  return { addBothWays, isBeingAdded: (url: string): boolean => urlsBeingAdded.has(url) };
}

function createMachineRegistry({ configStore, ownBuild, hasOpenView, isDeviceTrusted = () => false, linkBackGrants = null }: MachineRegistryOptions): MachineRegistry {
  const configuredEntries = configStore.config.machines ?? [];
  const configuredIds = configuredEntries.map((entry) => entry.id);
  const credentials = createMachineCredentials({ configPath: configStore.configPath });
  const homeId = createHomeIdentity({ configPath: configStore.configPath });
  const sleepRecord = createMachineSleepRecord({ configPath: configStore.configPath, machineIds: configuredIds });
  const linkBackRecords = createLinkBackRecords({ configPath: configStore.configPath, machineIds: configuredIds, grants: linkBackGrants });
  const links = createMachineLinks({ credentials, homeId, isAsleep: sleepRecord.isAsleep, ownBuild });
  const handLinks = createHandLinks({
    homeId, ownBuild, isDeviceTrusted,
    isConfiguredMachine: (machineId, name) => (configStore.config.machines ?? []).some((entry) => entry.id === machineId || entry.name.toLowerCase() === name.toLowerCase()),
    outboundCount: () => (configStore.config.machines ?? []).length,
  });
  const events = mergeRegistryEvents(links, handLinks);
  const power = createMachinePower({ links, sleepRecord, hasOpenView });
  const connectPaired = createPairedConnector({ configStore, links, handLinks, sleepRecord });
  const { addMachine, removeMachine } = createMachineChanges({ configStore, credentials, links, handLinks, connectPaired, linkBackRecords });
  const requestLinkBack = createLinkBackRequester({ grants: linkBackGrants, homeId, records: linkBackRecords, accessOf: (machineId) => links.linkOf(machineId)?.frameAccess() ?? null, isLinked: (machineId) => links.linkOf(machineId) !== undefined });
  const afterLastChange = createChangeQueue();
  const { addBothWays, isBeingAdded } = createTwoWayAdd({ addMachine, afterLastChange, requestLinkBack });
  const acceptLinkBack = createLinkBackAcceptance({ configStore, credentials, connectPaired, addMachine, linkBackRecords, isBeingAdded });

  links.events.on('removed', linkBackRecords.drop);

  if (!credentials.forgetAllExcept(configuredIds)) console.warn('[machines] credentials of machines no longer in config.json could not be deleted at this start');
  links.reconcile(configuredEntries);
  return {
    homeId, events,
    add: addBothWays,
    acceptLinkBack: (request) => afterLastChange(() => acceptLinkBack(request)),
    isLinkBack: linkBackRecords.isLinkBack,
    remove: (name) => afterLastChange(() => removeMachine(name)),
    list: () => [...links.views(), ...handLinks.views()],
    outboundEntryOf: (machineId) => links.linkOf(machineId)?.view().entry ?? null,
    ensureUp: power.ensureUp, noteUse: power.noteUse,
    frameAccess: (machineId) => links.linkOf(machineId)?.frameAccess() ?? null,
    acceptHand: handLinks.acceptHand, hasHand: handLinks.hasHand, askHand: handLinks.ask,
    uploadBundleToHand: handLinks.uploadBundle, handDeviceIdOf: handLinks.deviceIdOf,
    handLocalAgentsOf: handLinks.localAgentsOf, handLocalLoginAgentsOf: handLinks.localLoginAgentsOf,
    closeUntrusted: handLinks.closeUntrusted,
    applyConfig: ({ machines }) => {
      const nextEntries = machines ?? [];
      configStore.config.machines = machines;
      handLinks.reconcileConfigured(nextEntries);
      links.reconcile(nextEntries);
    },
    stop: () => { power.stop(); links.stop(); handLinks.stop(); },
  };
}

export { createMachineRegistry };
export type { MachineOutcome, MachineRegistry };
