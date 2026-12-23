import { MACHINE_LINK_PROTOCOL_VERSION } from '../../../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineInfo, MachineLinkState, MachineVersion, SessionSummary } from '../../../shared/contracts/machines.ts';
import { TASK_TITLE_CONTROL_CHARACTERS } from '../../../shared/contracts/session.ts';

const CONTROL_CHARACTERS = new RegExp(TASK_TITLE_CONTROL_CHARACTERS.source, 'g');

interface MachineLinkStatus {
  state: MachineLinkState;
  info: MachineInfo | null;
  sessions: SessionSummary[];
  problem: string | null;
}

type MachineLinkEvent =
  | { type: 'attempt-started' }
  | { type: 'frame-received'; frame: MachineFeedFrame }
  | { type: 'attempt-failed'; problem: string }
  | { type: 'version-refused'; info: MachineInfo | null; problem: string }
  | { type: 'feed-closed'; problem: string }
  | { type: 'sleep-command-ran' }
  | { type: 'wake-requested' }
  | { type: 'wake-failed'; problem: string };

const INITIAL_MACHINE_LINK_STATUS: MachineLinkStatus = Object.freeze({ state: 'connecting', info: null, sessions: [], problem: null });

function unlessPoweredDown(status: MachineLinkStatus, change: Partial<MachineLinkStatus>): MachineLinkStatus {
  return status.state === 'asleep' || status.state === 'waking' ? status : { ...status, ...change };
}

function sessionsAfterRows(sessions: readonly SessionSummary[], changed: readonly SessionSummary[], removedIds: readonly string[]): SessionSummary[] {
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  for (const session of changed) sessionById.set(session.id, session);
  for (const removedId of removedIds) sessionById.delete(removedId);
  return [...sessionById.values()];
}

function statusAfterFrame(status: MachineLinkStatus, frame: MachineFeedFrame): MachineLinkStatus {
  if (frame.type === 'summary') return { state: 'connected', info: frame.info, sessions: frame.sessions, problem: null };
  if (status.state !== 'connected') return status;
  return { ...status, info: frame.info ?? status.info, sessions: sessionsAfterRows(status.sessions, frame.changed, frame.removedIds) };
}

function nextMachineLinkStatus(status: MachineLinkStatus, event: MachineLinkEvent): MachineLinkStatus {
  switch (event.type) {
    case 'frame-received': return statusAfterFrame(status, event.frame);
    case 'version-refused': return { ...status, state: 'incompatible', info: event.info ?? status.info, problem: event.problem };
    case 'attempt-started': return unlessPoweredDown(status, { state: 'connecting' });
    case 'attempt-failed':
    case 'feed-closed': return unlessPoweredDown(status, { state: 'unreachable', problem: event.problem });
    case 'sleep-command-ran': return status.state === 'connected' ? { ...status, state: 'asleep', problem: null } : status;
    case 'wake-requested': return status.state === 'asleep' || status.state === 'unreachable' ? { ...status, state: 'waking', problem: null } : status;
    case 'wake-failed': return status.state === 'waking' ? { ...status, state: 'unreachable', problem: event.problem } : status;
  }
}

function versionRefusalOf(remote: MachineVersion, ownBuild: string): string | null {
  if (remote.protocol === MACHINE_LINK_PROTOCOL_VERSION) return null;
  const machineToUpdate = remote.protocol > MACHINE_LINK_PROTOCOL_VERSION ? 'this machine' : 'that machine';
  return `needs an update: it runs Glimmervoid ${withoutControlCharacters(remote.build)} (link protocol ${remote.protocol}) and this machine runs ${ownBuild} (link protocol ${MACHINE_LINK_PROTOCOL_VERSION}). Update Glimmervoid on ${machineToUpdate}.`;
}

function missingLinkRefusal(ownBuild: string): string {
  return `needs an update: its Glimmervoid is older than machine links, and this machine runs ${ownBuild} (link protocol ${MACHINE_LINK_PROTOCOL_VERSION}). Update Glimmervoid on that machine.`;
}

function machineIdFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
}

function withoutControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, ' ');
}

export { INITIAL_MACHINE_LINK_STATUS, machineIdFromName, missingLinkRefusal, nextMachineLinkStatus, versionRefusalOf, withoutControlCharacters };
export type { MachineLinkEvent };
