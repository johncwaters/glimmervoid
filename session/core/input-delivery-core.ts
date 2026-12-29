import crypto from "node:crypto";
import { MAX_TRACE_BODY_CHARS } from "../../shared/contracts/trace.ts";
import { maskSecrets } from "../../shared/secret-patterns.ts";
import { STATES } from "../../shared/states.ts";
import type { SessionState } from "../../shared/states.ts";
import { isPromptSubmit, LONE_ESCAPE } from "./waiting-input-core.ts";

type DeliveryWhen = "now" | "idle" | "ready";

type DeliveryRefusal = "destroyed" | "no-pty" | "not-idle";

type DeliveryOutcome =
  | { ok: true; kind: "pasted" | "queued" }
  | { ok: false; kind: "refused"; reason: DeliveryRefusal };

type DeliverySettlement = "submitted" | "withheld" | "pasted" | "expired" | "dropped";

interface DeliverOptions {
  when: DeliveryWhen;
  submit: boolean;
  origin?: 'operator' | 'system';
  replacesUnsentText?: boolean;
  timeoutMs?: number;
  shouldSubmit?: () => boolean;
  onSettled?: (settlement: DeliverySettlement, detail?: string) => void;
}

const SUBMIT_DELAY_MS = 300;
const QUEUED_DELIVERY_TIMEOUT_MS = 120_000;
const SUBMITTED_TURN_GRACE_MS = 10_000;
const PASTE_BREAKING_CONTROL_BYTES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MIN_CLEAR_KEY_COUNT = 200;
const NARROWEST_TERMINAL_COLUMNS = 40;

const READY_LANDING_STATES: readonly SessionState[] = [STATES.IDLE, STATES.RUNNING, STATES.WAITING, STATES.COMPLETE];

interface LandingFacts {
  state: SessionState;
  isBetweenTurns: boolean;
  hasOperatorDraft: boolean;
}

interface OperatorDraft {
  lastKeystrokeAtMs: number | null;
  endsWithEscape: boolean;
  endsWithLineContinuation: boolean;
}

const OPERATOR_DRAFT_STALE_MS = 10 * 60_000;
const EMPTY_OPERATOR_DRAFT: OperatorDraft = { lastKeystrokeAtMs: null, endsWithEscape: false, endsWithLineContinuation: false };
const DRAFT_CLEARING_KEYS = /[\x03\x15]/;

function draftAfterKeystrokes(draft: OperatorDraft, input: string, nowMs: number): OperatorDraft {
  if (input === LONE_ESCAPE) return draft.endsWithEscape ? EMPTY_OPERATOR_DRAFT : { ...draft, endsWithEscape: true };
  if (DRAFT_CLEARING_KEYS.test(input)) return EMPTY_OPERATOR_DRAFT;
  const isLineContinuation = draft.endsWithLineContinuation && input.startsWith("\r");
  if (isPromptSubmit(input) && !isLineContinuation) return EMPTY_OPERATOR_DRAFT;
  return { lastKeystrokeAtMs: nowMs, endsWithEscape: false, endsWithLineContinuation: input.endsWith("\\") };
}

function isDraftHeld(draft: OperatorDraft, nowMs: number): boolean {
  return draft.lastKeystrokeAtMs !== null && nowMs - draft.lastKeystrokeAtMs < OPERATOR_DRAFT_STALE_MS;
}

function cleanPastedText(text: string): string {
  return text.replaceAll(PASTE_BREAKING_CONTROL_BYTES, "");
}

function hashSteeringPromptText(text: string): string {
  return crypto.createHash("sha256").update(text.slice(0, MAX_TRACE_BODY_CHARS).trim(), "utf8").digest("hex");
}

function hashSystemDeliveryText(text: string, deliveredSecretValues: readonly string[] = []): string {
  const masked = maskSecrets(text.slice(0, MAX_TRACE_BODY_CHARS), deliveredSecretValues);
  return hashSteeringPromptText(masked);
}

function isLandedDeliverySettlement(settlement: DeliverySettlement): boolean {
  return settlement === "submitted" || settlement === "pasted" || settlement === "withheld";
}

function framePaste(text: string): string {
  return `${PASTE_START}${text}${PASTE_END}`;
}

function clearInputKeys(longestTextRowCount: number): string {
  return `\x05${"\x15".repeat(Math.max(MIN_CLEAR_KEY_COUNT, longestTextRowCount * 2))}`;
}

interface TextExtent {
  lineBreakCount: number;
  characterCount: number;
}

const EMPTY_TEXT_EXTENT: TextExtent = { lineBreakCount: 0, characterCount: 0 };

function extentWithText(extent: TextExtent, text: string): TextExtent {
  const lineBreakCount = text.match(/\r\n|\r|\n/g)?.length ?? 0;
  return { lineBreakCount: extent.lineBreakCount + lineBreakCount, characterCount: extent.characterCount + text.length };
}

function terminalRowCountOf({ lineBreakCount, characterCount }: TextExtent): number {
  return lineBreakCount + 1 + Math.ceil(characterCount / NARROWEST_TERMINAL_COLUMNS);
}

function canLandNow(when: DeliveryWhen, landing: LandingFacts): boolean {
  if (when === "now") return true;
  if (when === "idle") return landing.isBetweenTurns && !landing.hasOperatorDraft;
  return READY_LANDING_STATES.includes(landing.state);
}

function canSubmit({ when, landing, pastedAt, lastOperatorInputAt }: { when: DeliveryWhen; landing: LandingFacts; pastedAt: number; lastOperatorInputAt: number }): boolean {
  if (lastOperatorInputAt >= pastedAt) return false;
  return canLandNow(when, landing);
}

export { QUEUED_DELIVERY_TIMEOUT_MS, SUBMIT_DELAY_MS, SUBMITTED_TURN_GRACE_MS, canLandNow, canSubmit, cleanPastedText, clearInputKeys, draftAfterKeystrokes, EMPTY_OPERATOR_DRAFT, EMPTY_TEXT_EXTENT, extentWithText, framePaste, hashSteeringPromptText, hashSystemDeliveryText, isDraftHeld, isLandedDeliverySettlement, terminalRowCountOf };
export type { DeliverOptions, DeliveryOutcome, DeliverySettlement, DeliveryWhen, LandingFacts, OperatorDraft };
