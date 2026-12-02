import './trace-panel.css';
import { flush } from 'solid-js';
import { isPanelHidden } from './dom-helpers.ts';
import {
  formatTurnMetrics,
  hasEarlierTracePages,
  traceEmptyState,
  traceSessionStartedAtMs,
  toggleHiddenKind,
} from './trace-view-core.ts';
import type { TracePrepend, TraceTurn, TraceTurnAppend } from './trace-view-core.ts';
import {
  refreshTraceSelectionOnShow,
  requestEarlierTrace,
  selectTraceSession,
  setTraceLookingProbe,
  subscribeTrace,
  traceEarlierPageInputs,
  traceSnapshot,
} from './trace-store.ts';
import type { TraceChange, TraceTrim } from './trace-store.ts';
import { getTraceHiddenKinds, setTraceHiddenKinds } from './ui-prefs.ts';
import { createSyncedSignal } from './ui/store-signal.ts';
import { mountTracePanelIsland } from './TracePanel.tsx';
import type { TracePanelState, TracePanelView, TraceTurnContent, TraceTurnModel } from './TracePanel.tsx';
import type { ViewModule } from './view-registry-core.ts';

interface PrependReadingPosition {
  scrollElement: HTMLElement;
  previousScrollHeight: number;
  previousScrollTop: number;
}

let panelHost: HTMLElement | null = null;
let pendingReadingPosition: PrependReadingPosition | null = null;
let turnModelByTurn = new WeakMap<TraceTurn, TraceTurnModel>();

function residentTurns(): readonly TraceTurn[] {
  return traceSnapshot().selectedTrace?.grouping.turns ?? [];
}

function emptyTextOf(sessionId: string | null, hasSession: boolean): string | null {
  if (!hasSession) return traceEmptyState(null);
  if (residentTurns().length > 0) return null;
  const { pendingSessionId, sessionOptions, selectedTrace } = traceSnapshot();
  const session = sessionOptions.find((option) => option.id === sessionId) ?? null;
  const isFirstPageLoading = pendingSessionId === sessionId && !selectedTrace?.hasLoadedOnce;
  return isFirstPageLoading ? 'Loading trace.' : traceEmptyState(session);
}

function currentView(): TracePanelView {
  const { sessionOptions, selectedSessionId, selectedTrace, traceFailureText } = traceSnapshot();
  const hasSession = sessionOptions.some((option) => option.id === selectedSessionId);
  return {
    sessionOptions,
    selectedSessionId,
    filePath: selectedTrace?.filePath ?? '',
    sessionStartedAtMs: selectedTrace
      ? traceSessionStartedAtMs(selectedTrace.firstOffset, selectedTrace.hasDroppedEarliestRows, selectedTrace.grouping.turns[0])
      : null,
    failureText: traceFailureText,
    emptyText: emptyTextOf(selectedSessionId, hasSession),
    showsLoadEarlier: hasEarlierTracePages(traceEarlierPageInputs()),
  };
}

const state: TracePanelState = {
  view: createSyncedSignal(currentView()),
  turns: createSyncedSignal<readonly TraceTurnModel[]>([]),
  hiddenKinds: createSyncedSignal<readonly string[]>(getTraceHiddenKinds()),
};

function contentOf(turn: TraceTurn): TraceTurnContent {
  return { head: turn.head, rows: [...turn.rows], hasTrimmedRows: turn.hasTrimmedRows, startedAt: turn.startedAt, metricsText: formatTurnMetrics(turn) };
}

function modelOf(turn: TraceTurn): TraceTurnModel {
  const knownModel = turnModelByTurn.get(turn);
  if (knownModel) {
    knownModel.content.update(contentOf(turn));
    return knownModel;
  }
  const model: TraceTurnModel = { content: createSyncedSignal(contentOf(turn)) };
  turnModelByTurn.set(turn, model);
  return model;
}

function rebuildTurns(): void {
  state.turns.update(residentTurns().map(modelOf));
}

function resetTurns(): void {
  turnModelByTurn = new WeakMap();
  rebuildTurns();
}

function showAppendedRecords(appends: readonly TraceTurnAppend[]): void {
  const turns = residentTurns();
  const models = [...state.turns.peek()];
  for (const append of appends) {
    const turn = turns[append.turnIndex];
    if (!turn) continue;
    if (append.isNewTurn) models.push(modelOf(turn));
    if (!append.isNewTurn) models[append.turnIndex]?.content.update(contentOf(turn));
  }
  if (models.length !== turns.length) {
    rebuildTurns();
    return;
  }
  state.turns.update(models);
}

function showPrependedRecords(prepend: TracePrepend): void {
  if (panelHost) pendingReadingPosition = { scrollElement: panelHost, previousScrollHeight: panelHost.scrollHeight, previousScrollTop: panelHost.scrollTop };
  if (prepend.needsRerender) {
    rebuildTurns();
    return;
  }
  const firstResidentTurn = residentTurns()[prepend.newTurns.length];
  if (firstResidentTurn) modelOf(firstResidentTurn);
  state.turns.update([...prepend.newTurns.map(modelOf), ...state.turns.peek()]);
}

function restoreReadingPosition(): void {
  const readingPosition = pendingReadingPosition;
  pendingReadingPosition = null;
  if (!readingPosition) return;
  flush();
  const { scrollElement, previousScrollHeight, previousScrollTop } = readingPosition;
  scrollElement.scrollTop = previousScrollTop + scrollElement.scrollHeight - previousScrollHeight;
}

function showTrimmedRecords(trim: TraceTrim): void {
  if (trim.droppedTurnCount > 0) state.turns.update(state.turns.peek().slice(trim.droppedTurnCount));
  const oldestTurn = residentTurns()[0];
  if (trim.droppedRowCount > 0 && oldestTurn) modelOf(oldestTurn);
  restoreReadingPosition();
}

function applyTraceChange(change: TraceChange): void {
  applyTurnChange(change);
  state.view.update(currentView());
}

function applyTurnChange(change: TraceChange): void {
  switch (change.kind) {
    case 'selection-reset':
      resetTurns();
      return;
    case 'rebuild':
      rebuildTurns();
      return;
    case 'header':
      return;
    case 'sessions':
      if (change.hasSelectionChanged) resetTurns();
      return;
    case 'records-appended':
      showAppendedRecords(change.appends);
      return;
    case 'records-prepended':
      showPrependedRecords(change.prepend);
      return;
    case 'trimmed':
      showTrimmedRecords(change.trim);
      return;
  }
}

function toggleKind(kind: string): void {
  const hiddenKinds = toggleHiddenKind(state.hiddenKinds.peek(), kind);
  setTraceHiddenKinds(hiddenKinds);
  state.hiddenKinds.update(hiddenKinds);
}

function mountTraceView(parent: HTMLElement): void {
  if (panelHost) return;
  panelHost = parent;
  setTraceLookingProbe(() => !isPanelHidden(parent));
  subscribeTrace(applyTraceChange);
  rebuildTurns();
  state.view.update(currentView());
  mountTracePanelIsland(parent, state, { selectSession: selectTraceSession, toggleKind, loadEarlier: requestEarlierTrace });
}

function refreshTraceView(): void {
  if (!panelHost) return;
  if (refreshTraceSelectionOnShow()) resetTurns();
  state.view.update(currentView());
}

export const view: ViewModule<HTMLElement> = { mount: mountTraceView, refresh: refreshTraceView };
