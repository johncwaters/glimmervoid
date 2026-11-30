import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SecretDecision } from '#shared/contracts/secrets.ts';
import { sendControlRequest } from '../control-ws.ts';

const RESEND_WINDOW_MS = 15_000;
const REPLY_TIMEOUT_MS = 15_000;
const SAVE_REPLY_TIMEOUT_MS = 600_000;

export function secretDecisionTimeoutMs({ newValuesByName }: SecretDecision): number {
  return newValuesByName === undefined ? REPLY_TIMEOUT_MS : SAVE_REPLY_TIMEOUT_MS;
}

export function requestSecretDecision(type: string, payload?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<ServerMessage> {
  return sendControlRequest(type, payload, { ...options, carryWindowMs: RESEND_WINDOW_MS });
}
