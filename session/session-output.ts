import { createOutputRing } from "./core/output-ring.ts";
import type { OutputRingSlice, OutputRingStats } from "./core/output-ring.ts";
import { QUEUED_DELIVERY_TIMEOUT_MS, SUBMIT_DELAY_MS, SUBMITTED_TURN_GRACE_MS, canLandNow, canSubmit, clearInputKeys, draftAfterKeystrokes, EMPTY_OPERATOR_DRAFT, EMPTY_TEXT_EXTENT, extentWithText, framePaste, isDraftHeld, terminalRowCountOf } from "./core/input-delivery-core.ts";
import type { DeliverOptions, DeliveryOutcome, DeliverySettlement, DeliveryWhen, LandingFacts, OperatorDraft } from "./core/input-delivery-core.ts";
import { SCREEN_KEEPER_SEED_LIMIT, SCREEN_RESET } from "./core/screen-keeper-core.ts";
import { createScreenKeeper } from "./screen-keeper.ts";
import type { ScreenKeeperFactory } from "./screen-keeper.ts";
import { STATES, RESTARTABLE_STATES } from "../shared/states.ts";
import type { SessionState } from "../shared/states.ts";
import { clock } from "../shared/clock.ts";

interface StateChange {
  to: SessionState;
}

interface SessionEventBinder {
  (event: "state-change", listener: (change: StateChange) => void): void;
  (event: "exit", listener: () => void): void;
}

interface SessionOutputOptions {
  maxBytes: number;
  getState: () => SessionState;
  isBetweenTurns: () => boolean;
  isDestroyed: () => boolean;
  hasLivePty: () => boolean;
  lastOperatorInputAt: () => number;
  emptiesInputOnLineKill?: () => boolean;
  write: (text: string) => void;
  start: () => void;
  restart: () => void;
  on: SessionEventBinder;
  off: SessionEventBinder;
  screenKeeperFactory?: ScreenKeeperFactory | null;
  onPasteExpired?: (text: string) => void;
}

type SettleListener = (settlement: DeliverySettlement) => void;

interface QueuedDelivery {
  text: string;
  submit: boolean;
  replacesUnsentText: boolean | undefined;
  shouldSubmit?: () => boolean; onSettled: SettleListener | undefined;
  expiryTimer: NodeJS.Timeout;
}

type UnsentPaste = "none" | "chat" | "withheld-server" | "server";

interface Landing {
  text: string;
  when: DeliveryWhen;
  submit: boolean;
  replacesUnsentText: boolean | undefined;
  shouldSubmit?: () => boolean; onSettled: SettleListener | undefined;
}

interface ScreenSnapshot {
  data: string;
  offset: number;
}

interface SessionOutput {
  push(chunk: string): void;
  since(offset: number): OutputRingSlice;
  snapshot(): ScreenSnapshot;
  deepSnapshot(): Promise<ScreenSnapshot>;
  reset(): void;
  setMax(bytes: number): void;
  stats(): OutputRingStats;
  deliver(text: string, options: DeliverOptions): DeliveryOutcome;
  clearPendingPaste(): void;
  hasPendingPaste(): boolean;
  isDeliveryInFlight(): boolean;
  onDeliveryIdle(listener: () => void): void;
  forgetUnsubmittedComposerPaste(): void;
  holdsUnsentServerText(): boolean; hasUnsentComposerText(): boolean;
  hasOperatorDraft(): boolean;
  noteInputText(text: string): void;
  noteOperatorKeystrokes(input: string): void;
  noteDialog(dialog: "none" | "seen"): void;
  canEnterSendInput(): boolean;
  rememberSize(cols: number, rows: number): boolean;
  ptySize(): { cols: number; rows: number };
  disposeScreenKeeper(): void;
}

function settleLater(onSettled: SettleListener | undefined, settlement: DeliverySettlement): void {
  if (!onSettled) return;
  queueMicrotask(() => onSettled(settlement));
}

function createSessionOutput(options: SessionOutputOptions): SessionOutput {
  const ring = createOutputRing(options.maxBytes);
  const keeperFactory = options.screenKeeperFactory || createScreenKeeper;
  let keeper: ReturnType<ScreenKeeperFactory> | null = null;
  let keeperBaseOffset = 0;
  const queuedDeliveries: QueuedDelivery[] = [];
  let isWatchingForReady = false;
  let isDrainingQueue = false;
  let drainTimer: NodeJS.Timeout | null = null;
  let pendingSubmitListener: SettleListener | undefined;
  let unsentPaste: UnsentPaste = "none";
  let unsentExtent = EMPTY_TEXT_EXTENT;
  let longestTextRowCount = 0;
  let inputEmptiedCount = 0;
  let operatorDraft: OperatorDraft = EMPTY_OPERATOR_DRAFT;
  let dialogInTurn: "none" | "seen" = "none";
  let submittedTurnGraceEndsAt = 0;
  let graceEndTimer: NodeJS.Timeout | null = null;
  const deliveryIdleListeners = new Set<() => void>();
  let lastCols: number | null = null;
  let lastRows: number | null = null;

  function isDeliveryInFlight(): boolean {
    return hasPastesAhead() || clock.nowMs() < submittedTurnGraceEndsAt;
  }

  function announceIfDeliveryIdle(): void {
    queueMicrotask(() => {
      if (isDeliveryInFlight()) return;
      for (const listener of deliveryIdleListeners) listener();
    });
  }

  function endSubmittedTurnGrace(): void {
    if (graceEndTimer) clearTimeout(graceEndTimer);
    graceEndTimer = null;
    submittedTurnGraceEndsAt = 0;
    announceIfDeliveryIdle();
  }

  function startSubmittedTurnGrace(): void {
    if (graceEndTimer) clearTimeout(graceEndTimer);
    submittedTurnGraceEndsAt = clock.nowMs() + SUBMITTED_TURN_GRACE_MS;
    graceEndTimer = setTimeout(endSubmittedTurnGrace, SUBMITTED_TURN_GRACE_MS);
    graceEndTimer.unref();
  }

  function stopWatchingForReady(): void {
    if (!isWatchingForReady) return;
    isWatchingForReady = false;
    options.off("state-change", onStateChangeWhilePasteQueued);
  }

  function clearPendingPaste(): void {
    const droppedListeners = queuedDeliveries.map((queued) => queued.onSettled);
    for (const queued of queuedDeliveries) clearTimeout(queued.expiryTimer);
    queuedDeliveries.length = 0;
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
    isDrainingQueue = false;
    droppedListeners.push(pendingSubmitListener);
    pendingSubmitListener = undefined;
    stopWatchingForReady();
    for (const onSettled of droppedListeners) settleLater(onSettled, "dropped");
    announceIfDeliveryIdle();
  }

  function forgetUnsubmittedComposerPaste(): void {
    unsentPaste = "none";
    unsentExtent = EMPTY_TEXT_EXTENT;
    inputEmptiedCount += 1;
  }

  function hasPastesAhead(): boolean {
    return queuedDeliveries.length > 0 || isDrainingQueue;
  }

  function noteTextRows(text: string): void {
    unsentExtent = extentWithText(unsentExtent, text);
    longestTextRowCount = Math.max(longestTextRowCount, terminalRowCountOf(unsentExtent));
  }

  function blocksNextSubmit(): boolean {
    return unsentPaste === "chat" || unsentPaste === "server";
  }

  function holdsUnsentServerText(): boolean {
    return unsentPaste === "withheld-server" || unsentPaste === "server";
  }

  function notePasteLeftUnsent({ when, replacesUnsentText }: Pick<Landing, "when" | "replacesUnsentText">): void {
    const isFromServer = !replacesUnsentText || holdsUnsentServerText();
    const isBlocking = when === "ready" || blocksNextSubmit();
    if (!isFromServer) {
      unsentPaste = isBlocking ? "chat" : unsentPaste;
      return;
    }
    unsentPaste = isBlocking ? "server" : "withheld-server";
  }

  function clearUnsentText(): void {
    if (holdsUnsentServerText() || !options.isBetweenTurns() || !options.emptiesInputOnLineKill?.()) return;
    options.write(clearInputKeys(longestTextRowCount));
    forgetUnsubmittedComposerPaste();
    operatorDraft = EMPTY_OPERATOR_DRAFT;
  }

  function pasteIntoComposer({ text, when, submit, replacesUnsentText }: Landing): boolean {
    if (replacesUnsentText) clearUnsentText();
    noteTextRows(text);
    options.write(framePaste(text));
    if (when !== "ready") {
      if (!submit) notePasteLeftUnsent({ when, replacesUnsentText });
      return submit;
    }
    const willSubmit = submit && !blocksNextSubmit();
    if (willSubmit) return true;
    notePasteLeftUnsent({ when, replacesUnsentText });
    return false;
  }

  function landingFacts(): LandingFacts {
    return { state: options.getState(), isBetweenTurns: options.isBetweenTurns(), hasOperatorDraft: hasOperatorDraft() };
  }

  function submitIfStillAllowed({ when, replacesUnsentText, shouldSubmit }: Landing, pastedAt: number, emptiedCountAtPaste: number): DeliverySettlement {
    if (options.isDestroyed() || !options.hasLivePty()) return "dropped";
    if (shouldSubmit?.() === false || !canSubmit({ when, landing: landingFacts(), pastedAt, lastOperatorInputAt: options.lastOperatorInputAt() })) {
      if (inputEmptiedCount === emptiedCountAtPaste) notePasteLeftUnsent({ when, replacesUnsentText });
      return "withheld";
    }
    options.write("\r");
    startSubmittedTurnGrace();
    return "submitted";
  }

  function submitAfterDelayThenContinue(landing: Landing, pastedAt: number): void {
    isDrainingQueue = true;
    pendingSubmitListener = landing.onSettled;
    const emptiedCountAtPaste = inputEmptiedCount;
    drainTimer = setTimeout(() => {
      pendingSubmitListener = undefined;
      settleLater(landing.onSettled, submitIfStillAllowed(landing, pastedAt, emptiedCountAtPaste));
      pasteNextQueued();
    }, SUBMIT_DELAY_MS);
    drainTimer.unref();
  }

  function landPaste(landing: Landing): boolean {
    const pastedAt = clock.nowMs();
    if (pasteIntoComposer(landing)) {
      submitAfterDelayThenContinue(landing, pastedAt);
      return true;
    }
    settleLater(landing.onSettled, "pasted");
    return false;
  }

  function pasteNextQueued(): void {
    drainTimer = null;
    const next = queuedDeliveries.shift();
    if (!next) {
      clearPendingPaste();
      return;
    }
    clearTimeout(next.expiryTimer);
    if (options.isDestroyed() || !options.hasLivePty()) {
      settleLater(next.onSettled, "dropped");
      clearPendingPaste();
      return;
    }
    if (landPaste({ ...next, when: "ready" })) return;
    pasteNextQueued();
  }

  function startDrainingQueue(): void {
    if (queuedDeliveries.length === 0) return;
    isDrainingQueue = true;
    drainTimer = setTimeout(pasteNextQueued, 0);
    drainTimer.unref();
  }

  function onStateChangeWhilePasteQueued({ to }: StateChange): void {
    if (!canLandNow("ready", { ...landingFacts(), state: to })) return;
    stopWatchingForReady();
    startDrainingQueue();
  }

  function dropExpiredDelivery(expired: QueuedDelivery): void {
    const expiredIndex = queuedDeliveries.indexOf(expired);
    if (expiredIndex === -1) return;
    queuedDeliveries.splice(expiredIndex, 1);
    options.onPasteExpired?.(expired.text);
    settleLater(expired.onSettled, "expired");
    if (queuedDeliveries.length > 0 || isDrainingQueue) return;
    stopWatchingForReady();
    announceIfDeliveryIdle();
  }

  function enqueueAheadOfUnsubmittedPastes(queued: QueuedDelivery): void {
    const firstUnsubmittedIndex = queued.submit ? queuedDeliveries.findIndex((waiting) => !waiting.submit) : -1;
    if (firstUnsubmittedIndex === -1) {
      queuedDeliveries.push(queued);
      return;
    }
    queuedDeliveries.splice(firstUnsubmittedIndex, 0, queued);
  }

  function queueUntilReady({ text, submit, replacesUnsentText, shouldSubmit, onSettled }: Landing, timeoutMs: number): DeliveryOutcome {
    const stateBeforeWaiting = options.getState();
    const queued: QueuedDelivery = {
      text,
      submit,
      replacesUnsentText,
      shouldSubmit, onSettled,
      expiryTimer: setTimeout(() => dropExpiredDelivery(queued), timeoutMs),
    };
    queued.expiryTimer.unref();
    enqueueAheadOfUnsubmittedPastes(queued);
    if (!isDrainingQueue && !isWatchingForReady) {
      isWatchingForReady = true;
      options.on("state-change", onStateChangeWhilePasteQueued);
    }
    if (stateBeforeWaiting === STATES.DORMANT) options.start();
    if (RESTARTABLE_STATES.includes(stateBeforeWaiting)) options.restart();
    return { ok: true, kind: "queued" };
  }

  function deliver(text: string, { when, submit, replacesUnsentText, timeoutMs = QUEUED_DELIVERY_TIMEOUT_MS, shouldSubmit, onSettled }: DeliverOptions): DeliveryOutcome {
    if (options.isDestroyed()) return { ok: false, kind: "refused", reason: "destroyed" };
    const isReadyToLand = !hasPastesAhead() && options.hasLivePty() && canLandNow(when, landingFacts());
    if (when === "ready" && !isReadyToLand) return queueUntilReady({ text, when, submit, replacesUnsentText, shouldSubmit, onSettled }, timeoutMs);
    if (!options.hasLivePty()) return { ok: false, kind: "refused", reason: "no-pty" };
    if (when === "idle" && !isReadyToLand) return { ok: false, kind: "refused", reason: "not-idle" };
    landPaste({ text, when, submit: submit && !hasPastesAhead(), replacesUnsentText, shouldSubmit, onSettled });
    return { ok: true, kind: "pasted" };
  }

  function hasOperatorDraft(): boolean {
    return isDraftHeld(operatorDraft, clock.nowMs());
  }

  function ptySize(): { cols: number; rows: number } {
    return { cols: lastCols ?? 80, rows: lastRows ?? 24 };
  }

  function disposeScreenKeeper(): void {
    if (!keeper) return;
    keeper.dispose();
    keeper = null;
  }

  function rememberSize(cols: number, rows: number): boolean {
    const changed = lastCols !== cols || lastRows !== rows;
    lastCols = cols;
    lastRows = rows;
    if (changed && keeper) keeper.resize(cols, rows);
    return changed;
  }

  function push(chunk: string): void {
    ring.push(chunk);
    if (keeper?.push(chunk)) return;
    if (keeper && !keeper.isDrained()) return;
    disposeScreenKeeper();
    const { total, bytes } = ring.stats();
    keeperBaseOffset = Math.max(total - bytes, total - SCREEN_KEEPER_SEED_LIMIT);
    keeper = keeperFactory(ptySize());
    keeper.push(ring.since(keeperBaseOffset).data);
  }

  function reset(): void {
    disposeScreenKeeper();
    ring.reset();
  }

  function ringSnapshot(): ScreenSnapshot {
    return { data: SCREEN_RESET + ring.replay(), offset: ring.stats().total };
  }

  function snapshot(): ScreenSnapshot {
    if (!keeper || keeper.isOverrun()) return ringSnapshot();
    const tail = ring.since(keeperBaseOffset + keeper.parsedOffset());
    if (tail.evicted) return ringSnapshot();
    return { data: SCREEN_RESET + keeper.serialize() + tail.data, offset: ring.stats().total };
  }

  async function deepSnapshot(): Promise<ScreenSnapshot> {
    const deepKeeper = keeper;
    if (!deepKeeper || deepKeeper.isOverrun()) return ringSnapshot();
    const deepScreen = await deepKeeper.serializeDeep();
    if (!deepScreen || keeper !== deepKeeper) return ringSnapshot();
    const tail = ring.since(keeperBaseOffset + deepScreen.parsedOffset);
    if (tail.evicted) return ringSnapshot();
    return { data: SCREEN_RESET + deepScreen.data + tail.data, offset: ring.stats().total };
  }

  options.on("exit", disposeScreenKeeper);
  options.on("exit", clearPendingPaste);
  options.on("exit", forgetUnsubmittedComposerPaste);
  options.on("exit", () => { operatorDraft = EMPTY_OPERATOR_DRAFT; });
  options.on("state-change", ({ to }: StateChange) => {
    if (to === STATES.RUNNING || to === STATES.WAITING) endSubmittedTurnGrace();
  });

  return {
    push,
    since: (offset) => ring.since(offset),
    snapshot,
    deepSnapshot,
    reset,
    setMax: (bytes) => ring.setMax(bytes),
    stats: () => ring.stats(),
    deliver,
    clearPendingPaste,
    hasPendingPaste: () => queuedDeliveries.length > 0,
    isDeliveryInFlight,
    onDeliveryIdle: (listener) => { deliveryIdleListeners.add(listener); },
    forgetUnsubmittedComposerPaste,
    holdsUnsentServerText, hasUnsentComposerText: () => unsentPaste !== "none" || hasOperatorDraft(),
    hasOperatorDraft,
    noteInputText: noteTextRows,
    noteOperatorKeystrokes: (input) => { operatorDraft = draftAfterKeystrokes(operatorDraft, input, clock.nowMs()); },
    noteDialog: (dialog) => { dialogInTurn = dialog; },
    canEnterSendInput: () => dialogInTurn === "none" || options.isBetweenTurns(),
    rememberSize,
    ptySize,
    disposeScreenKeeper,
  };
}

export { createSessionOutput };
export type { ScreenSnapshot, SessionOutput, SessionOutputOptions };
