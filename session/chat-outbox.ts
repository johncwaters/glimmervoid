import { randomUUID } from "node:crypto";
import { CHAT_OUTBOX_FAILURE_MAX_CHARS, CHAT_OUTBOX_MAX_ENTRIES } from "../shared/contracts/session.ts";
import type { ChatOutboxEntry, ChatOutboxOrigin } from "../shared/contracts/session.ts";
import { unrefTimer } from "../shared/timer-deps.ts";
import type { DeliverySettlement } from "./core/input-delivery-core.ts";

const SUBMITTED_UNRECORDED_MAX_MS = 15_000;
const OUTBOX_FULL_TEXT = `${CHAT_OUTBOX_MAX_ENTRIES} messages are already waiting, so this one was not queued.`;

const TERMINAL_SETTLEMENTS: ReadonlySet<DeliverySettlement> = new Set(["pasted", "withheld"]);
const UNDELIVERED_TEXT_BY_SETTLEMENT: Record<Exclude<DeliverySettlement, "submitted">, string> = {
  pasted: "The message is in the agent input box but was not sent, because text typed in the terminal is still waiting there. Open Terminal to send or clear it.",
  withheld: "The message is in the agent input box but was not sent, because you typed in the terminal meanwhile. Open Terminal to send or clear it.",
  expired: "The agent did not become ready in time, so the message was not sent.",
  dropped: "The session ended before the message was sent.",
};
const RESTARTED_TEXT = "The session restarted before the message was sent.";
const RESTARTED_BEFORE_TURN_TEXT = "The session restarted before a turn started for this message. Cancel to get the text back.";
const TERMINAL_HOLD_TEXT = {
  "typing": "Waiting: you are typing in Terminal",
  "unsent-prompt": "Waiting: send or clear the prompt in Terminal",
};
const NOT_TAKEN_TEXT = "The agent did not start a turn for this message. Open Terminal to see why, or Cancel to get the text back.";

type TerminalHold = keyof typeof TERMINAL_HOLD_TEXT;

interface ChatOutboxPort {
  canTakeMessage(): boolean;
  hasTerminal(): boolean;
  terminalHold(): TerminalHold | null;
  reportsTurnStarts(): boolean;
  recordsPrompts(): boolean;
  isDeliveryInFlight(): boolean;
  deliver(entry: ChatOutboxEntry, onSettled: (settlement: DeliverySettlement, detail?: string) => void): { ok: boolean; reason?: string };
  noteSubmitted(entry: ChatOutboxEntry): void;
  noteTaken(entry: ChatOutboxEntry, submittedAtMs: number): void;
  nowMs(): number;
  noteNotTaken(): void;
  emitChange(entries: ChatOutboxEntry[]): void;
}

type QueueOutcome = { ok: true; entryId: string } | { ok: false; error: string };

interface ChatOutbox {
  entries(): ChatOutboxEntry[];
  queue(text: string, attachments: readonly string[], origin: ChatOutboxOrigin): QueueOutcome;
  adopt(carriedEntries: readonly ChatOutboxEntry[]): void;
  cancel(entryId: string): ChatOutboxEntry[];
  sendNext(entryId: string): boolean;
  drain(): void;
  noteTurnStarted(): void;
  noteTurnTaken(): void;
  takenEntryIds(): string[];
  settleUnrecordedPrompts(entryIds: readonly string[]): void;
  dispose(): void;
}

function isWaitingToSend(entry: ChatOutboxEntry): boolean {
  return entry.state === "held" || entry.state === "next";
}

function withoutTerminalHold(entry: ChatOutboxEntry): ChatOutboxEntry {
  if (!isWaitingToSend(entry) || entry.failure === null || !Object.values(TERMINAL_HOLD_TEXT).includes(entry.failure)) return entry;
  return { ...entry, failure: null, shouldOpenTerminal: false };
}

function createChatOutbox(port: ChatOutboxPort): ChatOutbox {
  let outboxEntries: ChatOutboxEntry[] = [];
  const unrecordedTimerByEntryId = new Map<string, ReturnType<typeof setTimeout>>();
  const submittedAtByEntryId = new Map<string, number>();

  function publish(nextEntries: ChatOutboxEntry[]): void {
    outboxEntries = nextEntries;
    port.emitChange(outboxEntries);
  }

  function replaceEntry(entryId: string, change: Partial<ChatOutboxEntry>): void {
    publish(outboxEntries.map((entry) => (entry.entryId === entryId ? { ...entry, ...change } : entry)));
  }

  function settle(entryId: string, settlement: DeliverySettlement, detail?: string): void {
    if (settlement === "submitted") {
      const submittedEntry = outboxEntries.find((entry) => entry.entryId === entryId);
      if (submittedEntry) port.noteSubmitted(submittedEntry);
      if (!port.hasTerminal()) {
        if (submittedEntry) port.noteTaken(submittedEntry, port.nowMs());
        publish(outboxEntries.filter((entry) => entry.entryId !== entryId));
        drain();
        return;
      }
      submittedAtByEntryId.set(entryId, port.nowMs());
      replaceEntry(entryId, { state: "submitted" });
      awaitTurnFor(entryId);
      drain();
      return;
    }
    if (!port.hasTerminal()) {
      const failure = (detail !== undefined && detail.length > 0 ? detail : UNDELIVERED_TEXT_BY_SETTLEMENT.dropped).slice(0, CHAT_OUTBOX_FAILURE_MAX_CHARS);
      replaceEntry(entryId, { state: "failed", failure, shouldOpenTerminal: false });
      return;
    }
    replaceEntry(entryId, { state: "failed", failure: UNDELIVERED_TEXT_BY_SETTLEMENT[settlement], shouldOpenTerminal: TERMINAL_SETTLEMENTS.has(settlement) });
  }

  function stopUnrecordedTimers(): void {
    for (const timer of unrecordedTimerByEntryId.values()) clearTimeout(timer);
    unrecordedTimerByEntryId.clear();
  }

  function awaitTurnFor(entryId: string): void {
    unrecordedTimerByEntryId.set(entryId, unrefTimer(setTimeout(() => settleUnstartedTurn(entryId), SUBMITTED_UNRECORDED_MAX_MS)));
  }

  function markTaken(entry: ChatOutboxEntry): void {
    port.noteTaken(entry, submittedAtByEntryId.get(entry.entryId) ?? port.nowMs());
    submittedAtByEntryId.delete(entry.entryId);
  }

  function markSubmittedEntriesTaken(): ChatOutboxEntry[] {
    stopUnrecordedTimers();
    const submittedEntries = outboxEntries.filter((entry) => entry.state === "submitted");
    for (const submittedEntry of submittedEntries) {
      if (submittedAtByEntryId.has(submittedEntry.entryId)) markTaken(submittedEntry);
    }
    return submittedEntries;
  }

  function noteTurnStarted(): void {
    if (!port.recordsPrompts()) {
      noteTurnTaken();
      return;
    }
    markSubmittedEntriesTaken();
  }

  function takenEntryIds(): string[] {
    return outboxEntries.filter((entry) => entry.state === "submitted" && !submittedAtByEntryId.has(entry.entryId)).map((entry) => entry.entryId);
  }

  function settleUnrecordedPrompts(entryIds: readonly string[]): void {
    const settledEntryIds = new Set(entryIds);
    const isSettled = (entry: ChatOutboxEntry) => entry.state === "submitted" && settledEntryIds.has(entry.entryId);
    if (!outboxEntries.some(isSettled)) return;
    publish(outboxEntries.filter((entry) => !isSettled(entry)));
    drain();
  }

  function noteTurnTaken(): void {
    const takenEntries = markSubmittedEntriesTaken();
    if (takenEntries.length === 0) return;
    publish(outboxEntries.filter((entry) => entry.state !== "submitted"));
    drain();
  }

  function settleUnstartedTurn(entryId: string): void {
    unrecordedTimerByEntryId.delete(entryId);
    const submittedEntry = outboxEntries.find((entry) => entry.entryId === entryId && entry.state === "submitted");
    if (!submittedEntry) return;
    if (port.reportsTurnStarts()) {
      submittedAtByEntryId.delete(entryId);
      replaceEntry(entryId, { state: "failed", failure: NOT_TAKEN_TEXT, shouldOpenTerminal: true });
      port.noteNotTaken();
      return;
    }
    markTaken(submittedEntry);
    publish(outboxEntries.filter((entry) => entry.entryId !== entryId));
    drain();
  }

  function drain(): void {
    const hold = port.terminalHold();
    const isHoldStale = hold === null && outboxEntries.some((entry) => withoutTerminalHold(entry) !== entry);
    if (isHoldStale) publish(outboxEntries.map(withoutTerminalHold));
    if (!outboxEntries.every(isWaitingToSend)) return;
    const nextEntry = outboxEntries.find(isWaitingToSend);
    if (!nextEntry || !port.canTakeMessage()) return;
    if (port.isDeliveryInFlight()) return;
    if (hold !== null) {
      const failure = TERMINAL_HOLD_TEXT[hold];
      if (nextEntry.failure !== failure) replaceEntry(nextEntry.entryId, { failure, shouldOpenTerminal: true });
      return;
    }
    replaceEntry(nextEntry.entryId, { state: "sending" });
    const delivery = port.deliver(nextEntry, (settlement, detail) => settle(nextEntry.entryId, settlement, detail));
    if (!delivery.ok) {
      const deliveryVerb = port.hasTerminal() ? "typed into" : "sent to";
      const failure = `The message could not be ${deliveryVerb} the session: ${delivery.reason ?? "unknown reason"}.`.slice(0, CHAT_OUTBOX_FAILURE_MAX_CHARS);
      replaceEntry(nextEntry.entryId, { state: "failed", failure, shouldOpenTerminal: false });
    }
  }

  function queue(text: string, attachments: readonly string[], origin: ChatOutboxOrigin): QueueOutcome {
    if (outboxEntries.length >= CHAT_OUTBOX_MAX_ENTRIES) return { ok: false, error: OUTBOX_FULL_TEXT };
    const entryId = randomUUID();
    publish([...outboxEntries, { entryId, text, attachments: [...attachments], state: "held", failure: null, shouldOpenTerminal: false, origin }]);
    drain();
    return { ok: true, entryId };
  }

  function cancel(entryId: string): ChatOutboxEntry[] {
    const cancelIndex = outboxEntries.findIndex((entry) => entry.entryId === entryId);
    const cancelledEntry = outboxEntries[cancelIndex];
    if (!cancelledEntry || cancelledEntry.state === "sending" || cancelledEntry.state === "submitted") return [];
    const cancelledEntries = cancelledEntry.state === "failed" ? outboxEntries.slice(cancelIndex) : [cancelledEntry];
    publish(outboxEntries.filter((entry) => !cancelledEntries.includes(entry)));
    drain();
    return cancelledEntries;
  }

  function sendNext(entryId: string): boolean {
    const heldEntry = outboxEntries.find((entry) => entry.entryId === entryId);
    if (heldEntry?.state !== "held") return false;
    if (outboxEntries.some((entry) => entry.state === "failed")) return false;
    const otherEntries = outboxEntries.filter((entry) => entry !== heldEntry);
    const firstHeldIndex = otherEntries.findIndex((entry) => entry.state === "held");
    const insertIndex = firstHeldIndex < 0 ? otherEntries.length : firstHeldIndex;
    publish([...otherEntries.slice(0, insertIndex), { ...heldEntry, state: "next" }, ...otherEntries.slice(insertIndex)]);
    return true;
  }

  function carriedEntryOf(entry: ChatOutboxEntry): ChatOutboxEntry {
    if (entry.state === "sending") return { ...entry, state: "failed", failure: RESTARTED_TEXT };
    if (entry.state === "failed" && entry.shouldOpenTerminal) return { ...entry, failure: RESTARTED_TEXT, shouldOpenTerminal: false };
    if (isWaitingToSend(entry)) return withoutTerminalHold(entry);
    if (entry.state !== "submitted") return entry;
    return { ...entry, state: "failed", failure: RESTARTED_BEFORE_TURN_TEXT };
  }

  function adopt(carriedEntries: readonly ChatOutboxEntry[]): void {
    if (carriedEntries.length === 0) return;
    publish(carriedEntries.map(carriedEntryOf));
    drain();
  }

  function dispose(): void {
    stopUnrecordedTimers();
    submittedAtByEntryId.clear();
  }

  return { entries: () => outboxEntries, queue, adopt, cancel, sendNext, drain, noteTurnStarted, noteTurnTaken, takenEntryIds, settleUnrecordedPrompts, dispose };
}

export { createChatOutbox };
export type { ChatOutbox, TerminalHold };
