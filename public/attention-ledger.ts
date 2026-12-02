import { markManagerAnswersSeen, unseenManagerAnswersFor } from './session-card/manager-decisions.ts';
import { answeredForYouText, managerDecisionText } from './attention-core.ts';
import { mountAttentionLedger } from './attention/AttentionLedger.tsx';
import type { AttentionLedgerEntry, AttentionLedgerView } from './attention/AttentionLedger.tsx';
import { createSyncedSignal } from './ui/store-signal.ts';

interface AttentionLedgerRow {
  id: string;
  name?: string | null;
}

interface AttentionLedgerState {
  view: ReturnType<typeof createSyncedSignal<AttentionLedgerView>>;
  rows: readonly AttentionLedgerRow[];
  openEntries: readonly AttentionLedgerEntry[] | null;
}

const ledgerStateByElement = new WeakMap<HTMLElement, AttentionLedgerState>();

function ledgerStateOf(ledger: HTMLElement) {
  const state = ledgerStateByElement.get(ledger);
  if (!state) throw new Error('attention ledger was not built by buildAttentionLedger');
  return state;
}

function ledgerEntriesOf(rows: readonly AttentionLedgerRow[]): AttentionLedgerEntry[] {
  return rows
    .flatMap((row) => unseenManagerAnswersFor(row.id).map((decision) => ({ sessionId: row.id, seq: decision.seq, ts: decision.ts, text: `${row.name ?? ''}: ${managerDecisionText(decision)}` })))
    .sort((first, second) => second.ts - first.ts)
    .map(({ sessionId, seq, text }) => ({ key: `${sessionId}:${seq}`, sessionId, seq, text }));
}

export function buildAttentionLedger(onOpenSession: (sessionId: string) => void) {
  const view = createSyncedSignal<AttentionLedgerView>({ countText: '', isHidden: true, isOpen: false, entries: [] });
  const ledger = mountAttentionLedger({
    view,
    onToggle: () => toggleAnswers(ledger),
    onOpen: (sessionId) => {
      closeAnswers(ledger);
      onOpenSession(sessionId);
    },
  });
  ledgerStateByElement.set(ledger, { view, rows: [], openEntries: null });
  return ledger;
}

export function paintAttentionLedger(ledger: HTMLElement, rows: readonly AttentionLedgerRow[]) {
  const state = ledgerStateOf(ledger);
  state.rows = rows;
  const answeredCount = (state.openEntries ?? ledgerEntriesOf(rows)).length;
  state.view.update((current) => ({ ...current, countText: answeredForYouText(answeredCount), isHidden: answeredCount === 0 }));
}

function toggleAnswers(ledger: HTMLElement) {
  const state = ledgerStateOf(ledger);
  if (state.openEntries) {
    closeAnswers(ledger);
    return;
  }
  const entries = ledgerEntriesOf(state.rows);
  state.openEntries = entries;
  state.view.update((current) => ({ ...current, isOpen: true, entries }));
  const listedThroughSeqBySessionId = new Map<string, number>();
  for (const { sessionId, seq } of entries) listedThroughSeqBySessionId.set(sessionId, Math.max(seq, listedThroughSeqBySessionId.get(sessionId) ?? 0));
  for (const [sessionId, listedThroughSeq] of listedThroughSeqBySessionId) markManagerAnswersSeen(sessionId, listedThroughSeq);
}

function closeAnswers(ledger: HTMLElement) {
  const state = ledgerStateOf(ledger);
  state.openEntries = null;
  state.view.update((current) => ({ ...current, isOpen: false, entries: [] }));
  paintAttentionLedger(ledger, state.rows);
}
