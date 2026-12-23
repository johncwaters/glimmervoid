import crypto from 'node:crypto';
import path from 'node:path';

import { LinkedSessionId, MACHINE_ROW_LIMITS } from '../../../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineInfo, SessionSummary } from '../../../shared/contracts/machines.ts';
import type { ParentLink } from '../../../shared/contracts/session.ts';
import { ownerIdOf } from '../../../shared/parent-link.ts';
import { STATES } from '../../../shared/states.ts';
import { withoutControlCharacters } from './machine-link-core.ts';

interface SummarizedSession {
  id: string;
  name: string;
  path: string;
  agentId: string;
  state: SessionSummary['state'];
  attentionOwner: string;
  unseenOutcome: SessionSummary['unseenOutcome'];
  taskTitle: string | null;
  parent: ParentLink | null;
}

interface SessionListing {
  sessions: SessionSummary[];
  isCut: boolean;
}

function clippedLine(text: string, maxChars: number): string {
  return withoutControlCharacters(text.slice(0, maxChars)).replace(/\p{Cs}/gu, ' ');
}

function isLinkableId(sessionId: string): boolean {
  return LinkedSessionId.safeParse(sessionId).success;
}

function summaryOfSession(session: SummarizedSession, lastWorkedAt: number | null): SessionSummary {
  const ownerId = ownerIdOf(session.parent);
  return {
    id: session.id,
    name: clippedLine(session.name, MACHINE_ROW_LIMITS.nameChars),
    projectKey: crypto.createHash('sha256').update(session.path).digest('hex').slice(0, MACHINE_ROW_LIMITS.projectKeyChars),
    projectName: clippedLine(path.basename(session.path), MACHINE_ROW_LIMITS.projectNameChars),
    agent: clippedLine(session.agentId, MACHINE_ROW_LIMITS.agentChars),
    state: session.state,
    needsOperator: session.attentionOwner === 'operator' && session.state === STATES.WAITING,
    unseenOutcome: session.unseenOutcome,
    taskTitle: session.taskTitle === null ? null : clippedLine(session.taskTitle, MACHINE_ROW_LIMITS.taskTitleChars),
    lastWorkedAt,
    parentSessionId: ownerId !== null && isLinkableId(ownerId) ? ownerId : null,
  };
}

function listingOf<Listed extends SummarizedSession>(sessions: readonly Listed[], lastWorkedAtOf: (sessionId: string) => number | null): SessionListing {
  const linkable = sessions.filter(({ id }) => isLinkableId(id));
  const isCut = linkable.length > MACHINE_ROW_LIMITS.sessions;
  const byUrgency = isCut ? linkable.toSorted((left, right) => Number(left.state === STATES.DORMANT) - Number(right.state === STATES.DORMANT)) : linkable;
  return { sessions: byUrgency.slice(0, MACHINE_ROW_LIMITS.sessions).map((session) => summaryOfSession(session, lastWorkedAtOf(session.id))), isCut };
}

interface ChangedRows {
  changed: SessionSummary[];
  removedIds: string[];
}

function createSentRows() {
  const sentSummaryBySessionId = new Map<string, string>();
  const changedSessionIds = new Set<string>();

  return {
    noteChanged: (sessionId: string): void => { changedSessionIds.add(sessionId); },
    forgetSent: (): void => sentSummaryBySessionId.clear(),
    takeChanged: (summaries: readonly SessionSummary[]): ChangedRows => {
      const summaryById = new Map(summaries.map((summary) => [summary.id, summary]));
      const changed = [...changedSessionIds].flatMap((sessionId) => summaryById.get(sessionId) ?? [])
        .filter((summary) => sentSummaryBySessionId.get(summary.id) !== JSON.stringify(summary));
      const removedIds = [...changedSessionIds].filter((sessionId) => !summaryById.has(sessionId));
      for (const summary of changed) sentSummaryBySessionId.set(summary.id, JSON.stringify(summary));
      for (const sessionId of removedIds) sentSummaryBySessionId.delete(sessionId);
      changedSessionIds.clear();
      return { changed, removedIds };
    },
  };
}

function createFeedFrames() {
  const sentRows = createSentRows();
  let wasCut = false;
  let latestInfo: MachineInfo | null = null;

  return {
    noteChanged: (sessionId: string): void => {
      if (isLinkableId(sessionId)) sentRows.noteChanged(sessionId);
    },
    firstFrame: (machineInfo: MachineInfo, { sessions, isCut }: SessionListing): MachineFeedFrame => {
      sentRows.forgetSent();
      wasCut ||= isCut;
      latestInfo = machineInfo;
      return { type: 'summary', info: machineInfo, sessions };
    },
    nextFrame: (changedInfo: MachineInfo | undefined, { sessions, isCut }: SessionListing): MachineFeedFrame | null => {
      const { changed, removedIds } = sentRows.takeChanged(sessions);
      latestInfo = changedInfo ?? latestInfo;
      if (changedInfo === undefined && changed.length === 0 && removedIds.length === 0) return null;
      const isWholeListNeeded = isCut || wasCut || removedIds.length > MACHINE_ROW_LIMITS.sessions;
      wasCut = isCut;
      if (isWholeListNeeded && latestInfo !== null) return { type: 'summary', info: latestInfo, sessions };
      return { type: 'rows', info: changedInfo, changed, removedIds };
    },
  };
}

export { createFeedFrames, createSentRows, listingOf };
export type { SessionListing };
