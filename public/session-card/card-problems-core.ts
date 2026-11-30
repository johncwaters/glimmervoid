import { clock } from '#shared/clock.ts';
import type { ManagerDecision } from '#shared/contracts/question-manager.ts';
import type { AttentionNote } from '#shared/contracts/session.ts';
import { managerDecisionText } from '../attention-core.ts';

export interface AttentionNoteModel {
  text: string;
  othersText: string;
  newestAt: number;
}

export interface ManagerLineModel {
  text: string;
  earlierText: string;
  outcome: ManagerDecision['outcome'];
}

export interface ManagerHistoryRow {
  text: string;
  timeText: string;
  isoTime: string;
}

export function attentionNoteModelOf(notes: readonly AttentionNote[], dismissedThrough: number): AttentionNoteModel | null {
  const newestNote = notes[0];
  if (!newestNote || newestNote.at <= dismissedThrough) return null;
  return { text: newestNote.note, othersText: notes.length > 1 ? `${notes.length - 1} more` : '', newestAt: newestNote.at };
}

export function managerLineModelOf(latestUnseen: ManagerDecision, unseenCount: number): ManagerLineModel {
  return { text: managerDecisionText(latestUnseen), earlierText: unseenCount > 1 ? `${unseenCount - 1} earlier` : '', outcome: latestUnseen.outcome };
}

export function managerHistoryRows(decisions: readonly ManagerDecision[]): ManagerHistoryRow[] {
  return [...decisions].reverse().map((decision) => ({
    text: managerDecisionText(decision),
    timeText: clock.format(decision.ts, 'short-time'),
    isoTime: new Date(decision.ts).toISOString(),
  }));
}

export function toggledHistory(shown: ManagerHistoryRow[] | null, readHistory: () => ManagerHistoryRow[]): ManagerHistoryRow[] | null {
  return shown === null ? readHistory() : null;
}
