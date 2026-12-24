import crypto from 'node:crypto';
import path from 'node:path';

import { LinkedSessionId, MACHINE_ROW_LIMITS } from '../../../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineInfo, SessionAlert, SessionSummary } from '../../../shared/contracts/machines.ts';
import type { ParentLink } from '../../../shared/contracts/session.ts';
import { ownerIdOf } from '../../../shared/parent-link.ts';
import { isPlainSessionId } from '../../../shared/session-link.ts';
import { STATES } from '../../../shared/states.ts';
import { withoutControlCharacters } from './machine-link-core.ts';

interface SummarizedSession {
  id: string;
  name: string;
  path: string;
  isWorkspace: boolean;
  agentId: string;
  state: SessionSummary['state'];
  attentionOwner: string;
  unseenOutcome: SessionSummary['unseenOutcome'];
  taskTitle: string | null;
  parent: ParentLink | null;
  backgroundTracking: { activeAgentCount: () => number };
  _conversationApproval: { requestId: string } | null;
}

interface KnownSessionFacts {
  lastWorkedAtOf: (sessionId: string) => number | null;
  repositoryKeyOf: (projectPath: string) => string | null;
  alertOf: (sessionId: string) => SessionAlert | null;
}

interface SessionListing {
  sessions: SessionSummary[];
  isPartial: boolean;
  latestAlertSequence: number;
}

function clippedLine(text: string, maxChars: number): string {
  return withoutControlCharacters(text.slice(0, maxChars)).replace(/\p{Cs}/gu, ' ');
}

function isLinkableId(sessionId: string): boolean {
  return isPlainSessionId(sessionId) && LinkedSessionId.safeParse(sessionId).success;
}

function summaryOfSession(session: SummarizedSession, { lastWorkedAtOf, repositoryKeyOf, alertOf }: KnownSessionFacts): SessionSummary {
  const ownerId = ownerIdOf(session.parent);
  return {
    id: session.id,
    name: clippedLine(session.name, MACHINE_ROW_LIMITS.nameChars),
    projectKey: crypto.createHash('sha256').update(session.path).digest('hex').slice(0, MACHINE_ROW_LIMITS.projectKeyChars),
    repositoryKey: session.isWorkspace ? null : repositoryKeyOf(session.path),
    projectName: clippedLine(path.basename(session.path), MACHINE_ROW_LIMITS.projectNameChars),
    agent: clippedLine(session.agentId, MACHINE_ROW_LIMITS.agentChars),
    state: session.state,
    needsOperator: session.attentionOwner === 'operator' && session.state === STATES.WAITING,
    unseenOutcome: session.unseenOutcome,
    alert: alertOf(session.id),
    heldAskId: session._conversationApproval?.requestId ?? null,
    hasActiveAgents: session.backgroundTracking.activeAgentCount() > 0,
    taskTitle: session.taskTitle === null ? null : clippedLine(session.taskTitle, MACHINE_ROW_LIMITS.taskTitleChars),
    lastWorkedAt: lastWorkedAtOf(session.id),
    parentSessionId: ownerId !== null && isLinkableId(ownerId) ? ownerId : null,
  };
}

function listingOf<Listed extends SummarizedSession>(sessions: readonly Listed[], facts: KnownSessionFacts): SessionListing {
  const linkable = sessions.filter(({ id }) => isLinkableId(id));
  const byUrgency = linkable.length > MACHINE_ROW_LIMITS.sessions ? linkable.toSorted((left, right) => Number(left.state === STATES.DORMANT) - Number(right.state === STATES.DORMANT)) : linkable;
  const listed = byUrgency.slice(0, MACHINE_ROW_LIMITS.sessions).map((session) => summaryOfSession(session, facts));
  const latestAlertSequence = linkable.reduce((latest, { id }) => Math.max(latest, facts.alertOf(id)?.sequence ?? 0), 0);
  return { sessions: listed, isPartial: listed.length < sessions.length, latestAlertSequence };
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

function createFeedFrames(alertRunId: string) {
  const sentRows = createSentRows();
  let wasPartial = false;
  let latestInfo: MachineInfo | null = null;

  return {
    noteChanged: (sessionId: string): void => {
      if (isLinkableId(sessionId)) sentRows.noteChanged(sessionId);
    },
    firstFrame: (machineInfo: MachineInfo, listing: SessionListing): MachineFeedFrame => {
      sentRows.forgetSent();
      wasPartial ||= listing.isPartial;
      latestInfo = machineInfo;
      return { type: 'summary', info: machineInfo, ...listing, alertRunId };
    },
    nextFrame: (changedInfo: MachineInfo | undefined, listing: SessionListing): MachineFeedFrame | null => {
      const { sessions, isPartial } = listing;
      const { changed, removedIds } = sentRows.takeChanged(sessions);
      latestInfo = changedInfo ?? latestInfo;
      if (changedInfo === undefined && changed.length === 0 && removedIds.length === 0 && isPartial === wasPartial) return null;
      const isWholeListNeeded = isPartial || wasPartial || removedIds.length > MACHINE_ROW_LIMITS.sessions;
      wasPartial = isPartial;
      if (isWholeListNeeded && latestInfo !== null) return { type: 'summary', info: latestInfo, ...listing, alertRunId };
      return { type: 'rows', info: changedInfo, changed, removedIds };
    },
  };
}

export { clippedLine, createFeedFrames, createSentRows, listingOf };
export type { KnownSessionFacts, SessionListing };
