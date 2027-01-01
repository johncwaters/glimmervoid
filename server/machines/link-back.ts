import type { Express } from 'express';
import { z } from 'zod';

import { LINK_BACK_MIN_PROTOCOL, MACHINE_LINK_BACK_ROUTE, MachineLinkBackReply, MachineLinkBackRequest } from '../../shared/contracts/machine-link-back.ts';
import type { MachineLinkBackOutcome, MachinePairingOffer } from '../../shared/contracts/machine-link-back.ts';
import type { MachineView } from '../../shared/contracts/machines.ts';
import { MACHINE_LINK_BACKS_FILENAME } from '../core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from './config-owned-store.ts';
import { configOwnedKeys } from './core/config-owned-keys.ts';
import { negotiatedProtocolOf, protocolRangeOf } from './core/machine-link-core.ts';
import type { AnswerHome } from './linked-home-requests.ts';
import { askMachine } from './machine-client.ts';
import type { MachineAnswer } from './machine-client.ts';
import type { MachineFrameAccess } from './machine-link.ts';

const LINK_BACK_TIMEOUT_MS = 30_000;

const LinkBackRecord = z.strictObject({ isLinkBack: z.boolean(), grantedDeviceId: z.string().min(1).nullable() });
type LinkBackRecord = z.infer<typeof LinkBackRecord>;

const NO_LINK_BACK: LinkBackRecord = { isLinkBack: false, grantedDeviceId: null };

type MintedPairingLink = { ok: true; url: string; deviceId: string } | { ok: false; error: string };

interface LinkBackGrants {
  ownName: string;
  deviceIds: () => string[];
  isDeviceTrusted: (deviceId: string) => boolean;
  revokeDevice: (deviceId: string) => { ok: boolean; reason: string | null };
  mintPairingLink: (machineName: string) => Promise<MintedPairingLink>;
}

interface LinkBackRecords {
  isLinkBack(machineId: string): boolean;
  markLinkBack(machineId: string): void;
  noteGrant(machineId: string, deviceId: string): boolean;
  endGrant(machineId: string): boolean;
  drop(machineId: string): void;
}

function createLinkBackRecords({ configPath, machineIds, grants }: { configPath: string; machineIds: readonly string[]; grants: LinkBackGrants | null }): LinkBackRecords {
  const { isOwnKey, keyOf } = configOwnedKeys(configPath);
  const store = createConfigOwnedStore({ configPath, stateName: MACHINE_LINK_BACKS_FILENAME, recordSchema: LinkBackRecord });
  const recordByMachineId = new Map<string, LinkBackRecord>();
  const storedRecords = store.readSync();
  if (storedRecords === null) console.warn(`[machines] ${store.filePath} cannot be read, so a machine that linked back counts as one you added. Repair it or move it away, then restart Glimmervoid.`);
  for (const machineId of machineIds) {
    const record = store.recordOf(storedRecords ?? {}, machineId);
    if (record !== null) recordByMachineId.set(machineId, record);
  }

  function endAccess(machineId: string, { grantedDeviceId }: LinkBackRecord): boolean {
    if (grantedDeviceId === null) return true;
    const revoked = grants?.revokeDevice(grantedDeviceId) ?? { ok: false, reason: 'unavailable' };
    if (revoked.ok || revoked.reason === 'unknown') return true;
    console.warn(`[machines] the access ${machineId} has to this machine could not be revoked. Run glimmervoid pair --list, then glimmervoid pair --revoke ${grantedDeviceId}`);
    return false;
  }

  function change(machineId: string, changes: Partial<LinkBackRecord>): boolean {
    const record = { ...NO_LINK_BACK, ...recordByMachineId.get(machineId), ...changes };
    recordByMachineId.set(machineId, record);
    const isSaved = store.save(machineId, record);
    if (!isSaved) console.warn(`[machines] the link back of ${machineId} was not written to ${store.filePath}, so the next start forgets it`);
    return isSaved;
  }

  const configuredKeys = new Set(machineIds.map(keyOf));
  const orphans = Object.entries(storedRecords ?? {}).filter(([key]) => isOwnKey(key) && !configuredKeys.has(key));
  const hasEndedEveryOrphan = orphans.map(([key, record]) => endAccess(key, record)).every(Boolean);
  if (storedRecords !== null && hasEndedEveryOrphan && !store.forgetAllExcept(machineIds)) console.warn('[machines] link back records of machines no longer in config.json could not be deleted at this start');

  return {
    isLinkBack: (machineId) => recordByMachineId.get(machineId)?.isLinkBack ?? false,
    markLinkBack: (machineId) => { change(machineId, { isLinkBack: true }); },
    noteGrant: (machineId, deviceId) => change(machineId, { grantedDeviceId: deviceId }),
    endGrant: (machineId) => {
      const record = recordByMachineId.get(machineId);
      if (record === undefined) return true;
      if (!endAccess(machineId, record)) return false;
      change(machineId, { grantedDeviceId: null });
      return true;
    },
    drop: (machineId) => {
      const record = recordByMachineId.get(machineId);
      recordByMachineId.delete(machineId);
      if (record !== undefined && endAccess(machineId, record) && !store.forget(machineId)) console.warn(`[machines] the link back record of ${machineId} could not be deleted`);
    },
  };
}

interface LinkBackOptions {
  grants: LinkBackGrants | null;
  homeId: () => string;
  records: LinkBackRecords;
  accessOf: (machineId: string) => MachineFrameAccess | null;
  isLinked: (machineId: string) => boolean;
}

function createLinkBackRequester({ grants, homeId, records, accessOf, isLinked }: LinkBackOptions) {
  async function prepareOffer({ id, name }: MachineView['entry'], { ownName, mintPairingLink }: LinkBackGrants): Promise<{ offer?: MachinePairingOffer; deviceId?: string; problem: string | null }> {
    const pairing = await mintPairingLink(name);
    if (!pairing.ok) return { problem: pairing.error };
    if (!records.noteGrant(id, pairing.deviceId)) {
      records.endGrant(id);
      return { problem: 'the access it would get could not be recorded here' };
    }
    return { offer: { name: ownName, address: new URL(pairing.url).origin, pairingLink: pairing.url }, deviceId: pairing.deviceId, problem: null };
  }

  function whyUnavailable(view: MachineView): string | null {
    if (view.state !== 'connected') return 'it is not connected';
    const protocol = negotiatedProtocolOf(view.info, protocolRangeOf(view));
    return protocol === null || protocol < LINK_BACK_MIN_PROTOCOL ? 'it runs an older Glimmervoid that cannot link back' : null;
  }

  function settle(machineId: string, answer: MachineAnswer<MachineLinkBackReply>, hasRedeemed: boolean): MachineLinkBackOutcome {
    if (!isLinked(machineId)) return { ok: false, problem: 'it was removed here while it was linking back' };
    if (answer.kind === 'unanswered') {
      return { ok: false, problem: records.endGrant(machineId) ? 'it did not confirm, so the access it was offered is withdrawn' : 'it did not confirm, and may have access: check glimmervoid pair --list here' };
    }
    const { reply } = answer;
    if (reply.isFirstLinker) records.markLinkBack(machineId);
    if (!reply.isLinked || !hasRedeemed) records.endGrant(machineId);
    if (reply.isLinked) return { ok: true };
    return { ok: false, problem: reply.problem === null ? 'it did not link back' : `it answered: ${reply.problem}` };
  }

  return async (view: MachineView, { isOneWay }: { isOneWay: boolean }): Promise<MachineLinkBackOutcome> => {
    const { entry } = view;
    const unavailable = whyUnavailable(view);
    if (unavailable !== null) return { ok: false, problem: unavailable };
    const access = accessOf(entry.id);
    if (access === null) return { ok: false, problem: 'it is not connected' };
    if (grants === null) return { ok: false, problem: 'this Glimmervoid pairs no other machine' };
    const { offer, deviceId, problem } = isOneWay ? { problem: null } : await prepareOffer(entry, grants);
    const deviceIds = grants.deviceIds();
    const body: MachineLinkBackRequest = {
      activeDeviceIds: deviceIds.filter((id) => grants.isDeviceTrusted(id)),
      endedDeviceIds: deviceIds.filter((id) => !grants.isDeviceTrusted(id)),
      offer,
    };
    const answer = await askMachine({ machineUrl: access.origin, deviceCookie: access.deviceCookie, homeId: homeId(), route: MACHINE_LINK_BACK_ROUTE, body, timeoutMs: LINK_BACK_TIMEOUT_MS, replySchema: MachineLinkBackReply });
    const outcome = settle(entry.id, answer, deviceId !== undefined && grants.isDeviceTrusted(deviceId));
    return outcome.ok || problem === null ? outcome : { ok: false, problem };
  };
}

function mountLinkBackRoute(app: Express, { acceptLinkBack, answerHome }: { acceptLinkBack: (request: MachineLinkBackRequest) => Promise<MachineLinkBackReply>; answerHome: AnswerHome }): void {
  app.post(MACHINE_LINK_BACK_ROUTE, (request, response, next) => {
    answerHome(request, response, MachineLinkBackRequest, async (_home, linkBack) => ({ status: 200, body: await acceptLinkBack(linkBack) })).catch(next);
  });
}

export { createLinkBackRequester, createLinkBackRecords, mountLinkBackRoute };
export type { LinkBackGrants, LinkBackRecords, MintedPairingLink };
