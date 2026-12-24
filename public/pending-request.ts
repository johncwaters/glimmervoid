import { clock } from '#shared/clock.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';

export interface PendingRequest {
  type: string;
  requestId: string;
  payload: Record<string, unknown> | undefined;
  timeoutMs: number;
  socketWaitLeftMs: number;
  socketWaitStartedAtMs: number | null;
  madeAtMonotonicMs: number;
  madeAtWallMs: number;
  carryWindowMs: number;
  delivery: 'unsent' | 'sent';
  resolve: (message: ServerMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export function clearRequestTimer(pending: PendingRequest) {
  if (pending.timer !== null) clearTimeout(pending.timer);
  pending.timer = null;
  if (pending.socketWaitStartedAtMs === null) return;
  pending.socketWaitLeftMs = Math.max(0, pending.socketWaitLeftMs - (performance.now() - pending.socketWaitStartedAtMs));
  pending.socketWaitStartedAtMs = null;
}

export function madeAgoMsOf(pending: PendingRequest): number {
  const awakeMs = performance.now() - pending.madeAtMonotonicMs;
  const wallMsWithSleep = clock.nowMs() - pending.madeAtWallMs;
  return Math.max(awakeMs, wallMsWithSleep);
}

export function carryTimeLeftMs(pending: PendingRequest): number {
  return pending.carryWindowMs - madeAgoMsOf(pending);
}

export function unsentWaitMsOf(timeoutMs: number, maxUnsentWaitMs = timeoutMs): number {
  return Math.min(timeoutMs, maxUnsentWaitMs);
}

export function noteRequestSent(pending: PendingRequest, maxUnsentWaitMs?: number): void {
  if (pending.delivery === 'unsent') pending.socketWaitLeftMs += pending.timeoutMs - unsentWaitMsOf(pending.timeoutMs, maxUnsentWaitMs);
  pending.delivery = 'sent';
}
