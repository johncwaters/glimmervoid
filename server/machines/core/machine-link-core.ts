import { HAND_LINK_MIN_PROTOCOL, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_ROW_LIMITS } from '../../../shared/contracts/machines.ts';
import type { LinkedMachineState } from '../../../shared/contracts/agent-machines.ts';
import type { MachineFeedFrame, MachineInfo, MachineLinkState, MachineReason, MachineReasonCode, MachineUpdateDirection, MachineVersion, MachineView, SessionSummary } from '../../../shared/contracts/machines.ts';
import { TASK_TITLE_CONTROL_CHARACTERS } from '../../../shared/contracts/session.ts';

const CONTROL_CHARACTERS = new RegExp(TASK_TITLE_CONTROL_CHARACTERS.source, 'g');

interface MachineLinkStatus {
  state: MachineLinkState;
  info: MachineInfo | null;
  sessions: SessionSummary[];
  isPartial: boolean;
  problem: string | null;
  reason: MachineReason | null;
  failedSleep: string | null;
}

interface MachineRefusal {
  problem: string;
  reasonCode: MachineReasonCode;
}

type MachineLinkEvent =
  | { type: 'attempt-started' }
  | { type: 'frame-received'; frame: MachineFeedFrame }
  | { type: 'attempt-failed'; problem: string; reasonCode: MachineReasonCode | null }
  | ({ type: 'version-refused'; info: MachineInfo | null } & MachineRefusal)
  | { type: 'feed-closed'; problem: string; reasonCode: MachineReasonCode | null }
  | { type: 'sleep-command-ran' }
  | { type: 'sleep-failed'; detail: string }
  | { type: 'sleep-worked' }
  | { type: 'sleep-fields-changed' }
  | { type: 'wake-requested' }
  | { type: 'wake-failed'; detail: string };

type MachinePowerEvent = Extract<MachineLinkEvent, { type: 'sleep-command-ran' | 'sleep-failed' | 'sleep-worked' | 'wake-requested' | 'wake-failed' }>;

const REFUSALS_OF_A_RUNNING_MACHINE: ReadonlySet<MachineReasonCode | null> = new Set(['pairing-lost', 'not-owner', 'host-not-allowed', 'credentials-unreadable']);

const INITIAL_MACHINE_LINK_STATUS: MachineLinkStatus = Object.freeze({ state: 'connecting', info: null, sessions: [], isPartial: false, problem: null, reason: null, failedSleep: null });

function unlessPoweredDown(status: MachineLinkStatus, change: Partial<MachineLinkStatus>): MachineLinkStatus {
  return status.state === 'asleep' || status.state === 'waking' ? status : { ...status, ...change };
}

function reasonAfterFailure(status: MachineLinkStatus, reasonCode: MachineReasonCode | null): MachineReason | null {
  if (reasonCode !== null) return { code: reasonCode };
  return status.reason?.code === 'wake-failed' ? status.reason : null;
}

function statusAfterFailure(status: MachineLinkStatus, { problem, reasonCode }: { problem: string; reasonCode: MachineReasonCode | null }): MachineLinkStatus {
  const failed: MachineLinkStatus = { ...status, state: 'unreachable', problem, reason: reasonAfterFailure(status, reasonCode) };
  return REFUSALS_OF_A_RUNNING_MACHINE.has(reasonCode) ? failed : unlessPoweredDown(status, failed);
}

function withFailedSleep(status: MachineLinkStatus, failedSleep: string | null): MachineLinkStatus {
  return status.failedSleep === failedSleep ? status : { ...status, failedSleep };
}

function shownReasonOf({ state, reason, failedSleep }: Pick<MachineLinkStatus, 'state' | 'reason' | 'failedSleep'>): MachineReason | null {
  return state === 'connected' && failedSleep !== null ? { code: 'sleep-failed', detail: failedSleep } : reason;
}

function linkedMachineStateOf({ state, reason }: Pick<MachineLinkStatus, 'state' | 'reason'>): LinkedMachineState {
  if (state === 'connected' || state === 'waking' || state === 'asleep') return state;
  if (reason === null) return 'reconnecting';
  return reason.code === 'update-that-machine' || reason.code === 'update-this-machine' ? 'needs-update' : 'unreachable';
}

function sessionsAfterRows(sessions: readonly SessionSummary[], changed: readonly SessionSummary[], removedIds: readonly string[]): SessionSummary[] {
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  for (const session of changed) sessionById.set(session.id, session);
  for (const removedId of removedIds) sessionById.delete(removedId);
  return [...sessionById.values()];
}

function statusAfterFrame(status: MachineLinkStatus, frame: MachineFeedFrame): MachineLinkStatus {
  if (frame.type === 'summary') return { state: 'connected', info: frame.info, sessions: frame.sessions, isPartial: frame.isPartial, problem: null, reason: null, failedSleep: status.failedSleep };
  if (status.state !== 'connected') return status;
  return { ...status, info: frame.info ?? status.info, sessions: sessionsAfterRows(status.sessions, frame.changed, frame.removedIds) };
}

function isOverSessionLimit({ sessions }: MachineLinkStatus): boolean {
  return sessions.length > MACHINE_ROW_LIMITS.sessions;
}

function statusAfterPower(status: MachineLinkStatus, event: MachinePowerEvent | { type: 'sleep-fields-changed' }): MachineLinkStatus {
  switch (event.type) {
    case 'sleep-command-ran': return status.state === 'connected' ? { ...status, state: 'asleep', problem: null, reason: null } : status;
    case 'sleep-failed': return status.state === 'connected' ? withFailedSleep(status, event.detail) : status;
    case 'sleep-worked':
    case 'sleep-fields-changed': return withFailedSleep(status, null);
    case 'wake-requested': return status.state === 'asleep' || status.state === 'unreachable' || status.state === 'connecting' ? { ...status, state: 'waking', problem: null, reason: null } : status;
    case 'wake-failed': return status.state === 'waking' ? { ...status, state: 'unreachable', problem: `did not wake: ${event.detail}`, reason: { code: 'wake-failed', detail: event.detail } } : status;
  }
}

function nextMachineLinkStatus(status: MachineLinkStatus, event: MachineLinkEvent): MachineLinkStatus {
  switch (event.type) {
    case 'frame-received': return statusAfterFrame(status, event.frame);
    case 'version-refused': return { ...status, state: 'incompatible', info: event.info ?? status.info, problem: event.problem, reason: { code: event.reasonCode } };
    case 'attempt-started': return unlessPoweredDown(status, { state: 'connecting' });
    case 'attempt-failed':
    case 'feed-closed': return statusAfterFailure(status, event);
    default: return statusAfterPower(status, event);
  }
}

type ProtocolSkew = MachineUpdateDirection;

type ProtocolCompatibility =
  | { kind: 'compatible'; negotiatedProtocol: number; skew: ProtocolSkew | null }
  | ({ kind: 'incompatible' } & MachineRefusal);

const OWN_PROTOCOL_RANGE = Object.freeze({ protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION });
const HAND_PROTOCOL_RANGE = Object.freeze({ protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: HAND_LINK_MIN_PROTOCOL });

function protocolRangeOf(view: Pick<MachineView, 'entry'> | undefined): { protocol: number; minProtocol: number } {
  return view?.entry.url === null ? HAND_PROTOCOL_RANGE : OWN_PROTOCOL_RANGE;
}

function skewBetween(remoteProtocol: number, ownProtocol: number): ProtocolSkew | null {
  if (remoteProtocol === ownProtocol) return null;
  return remoteProtocol > ownProtocol ? 'update-this-machine' : 'update-that-machine';
}

function protocolCompatibilityOf(
  remote: MachineVersion,
  ownBuild: string,
  own: { protocol: number; minProtocol: number } = OWN_PROTOCOL_RANGE,
): ProtocolCompatibility {
  if (remote.minProtocol !== undefined && remote.minProtocol > remote.protocol) {
    return {
      kind: 'incompatible',
      reasonCode: 'not-understood',
      problem: `advertised an invalid link protocol range (${remote.minProtocol}..${remote.protocol}). Update Glimmervoid on both machines.`,
    };
  }
  const remoteMin = remote.minProtocol ?? remote.protocol;
  if (remote.protocol < own.minProtocol) {
    const problem = `needs an update: it runs Glimmervoid ${withoutControlCharacters(remote.build)} (link protocol ${remote.protocol}) and this machine runs ${ownBuild} (link protocol ${own.protocol}, minimum ${own.minProtocol}). Update Glimmervoid on that machine.`;
    return { kind: 'incompatible', problem, reasonCode: 'update-that-machine' };
  }
  if (own.protocol < remoteMin) {
    const problem = `needs an update: it runs Glimmervoid ${withoutControlCharacters(remote.build)} (link protocol ${remote.protocol}) and this machine runs ${ownBuild} (link protocol ${own.protocol}). Update Glimmervoid on this machine.`;
    return { kind: 'incompatible', problem, reasonCode: 'update-this-machine' };
  }
  return {
    kind: 'compatible',
    negotiatedProtocol: Math.min(remote.protocol, own.protocol),
    skew: skewBetween(remote.protocol, own.protocol),
  };
}

function versionRefusalOf(remote: MachineVersion, ownBuild: string): MachineRefusal | null {
  const compatibility = protocolCompatibilityOf(remote, ownBuild);
  return compatibility.kind === 'compatible' ? null : { problem: compatibility.problem, reasonCode: compatibility.reasonCode };
}

function negotiatedProtocolOf(machineVersion: MachineVersion | null, own: { protocol: number; minProtocol: number } = OWN_PROTOCOL_RANGE): number | null {
  if (machineVersion === null) return null;
  const compatibility = protocolCompatibilityOf(machineVersion, '', own);
  return compatibility.kind === 'compatible' ? compatibility.negotiatedProtocol : null;
}

function protocolSkewOf(machineVersion: MachineVersion | null, own: { protocol: number; minProtocol: number } = OWN_PROTOCOL_RANGE): ProtocolSkew | null {
  if (machineVersion === null) return null;
  const compatibility = protocolCompatibilityOf(machineVersion, '', own);
  return compatibility.kind === 'compatible' ? compatibility.skew : null;
}

function missingLinkRefusal(ownBuild: string): MachineRefusal {
  const problem = `needs an update: its Glimmervoid is older than machine links, and this machine runs ${ownBuild} (link protocol ${MACHINE_LINK_PROTOCOL_VERSION}). Update Glimmervoid on that machine.`;
  return { problem, reasonCode: 'update-that-machine' };
}

function machineIdFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
}

function withoutControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, ' ');
}

export { INITIAL_MACHINE_LINK_STATUS, isOverSessionLimit, linkedMachineStateOf, machineIdFromName, missingLinkRefusal, negotiatedProtocolOf, nextMachineLinkStatus, protocolCompatibilityOf, protocolRangeOf, protocolSkewOf, shownReasonOf, versionRefusalOf, withoutControlCharacters };
export type { MachineLinkEvent, MachineLinkStatus, MachinePowerEvent, MachineRefusal };
