import { createContext } from 'solid-js';
import type { DisplayCommentDecision } from '#shared/contracts/display-components.ts';

type DecisionsByDraft = ReadonlyMap<number, DisplayCommentDecision>;

const MAX_KEPT_SETS = 50;
const decisionsBySet = new Map<string, DecisionsByDraft>();

export const ShownViewAtContext = createContext<() => number>(() => 0);

export function commentSetKeyOf(sessionId: string | null, shownAt: number, elementId: string): string {
  return `${sessionId ?? ''}:${shownAt}:${elementId}`;
}

export function unsentDecisionsOf(setKey: string): DecisionsByDraft {
  return decisionsBySet.get(setKey) ?? new Map();
}

export function keepUnsentDecisions(setKey: string, decisions: DecisionsByDraft): void {
  decisionsBySet.delete(setKey);
  decisionsBySet.set(setKey, decisions);
  const [oldestKey] = decisionsBySet.keys();
  if (decisionsBySet.size > MAX_KEPT_SETS && oldestKey !== undefined) decisionsBySet.delete(oldestKey);
}

export function dropUnsentDecisions(setKey: string): void {
  decisionsBySet.delete(setKey);
}
