import crypto from 'node:crypto';
import { isRecord } from '../../../shared/coerce.ts';
import { hashSecret } from '../../core/pairing-token.ts';

const DEFAULT_WATCH_BRIDGE_PORT = 8765;
const DEFAULT_WATCH_BRIDGE_BIND_HOST = '0.0.0.0';
const MIN_WATCH_BRIDGE_TOKEN_CHARS = 16;
const MAX_WATCH_SESSIONS = 8;
export const MAX_WATCH_VOICE_DURATION_SECS = 600;
const MAX_SLOT_CHARS = 48;
const MAX_ID_CHARS = 64;
const MAX_AGENT_CHARS = 16;

interface WatchBridgeConfig {
  enabled: boolean;
  port: number;
  bindHost: string;
  token: string;
}

export interface WatchSessionRow {
  id: string;
  name: string;
  state: string;
  agent: string;
}

type WatchBadge = 'ERR' | 'WAIT' | 'RUN' | 'IDLE';

const BADGE_PRIORITY: Readonly<Record<WatchBadge, number>> = Object.freeze({
  ERR: 0,
  WAIT: 1,
  RUN: 2,
  IDLE: 3,
});

export function normalizeWatchBridgeConfig(raw: unknown): WatchBridgeConfig {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {};
  const isEnabled = source.enabled === true;
  const rawPort = source.port;
  const port = typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
    ? rawPort
    : DEFAULT_WATCH_BRIDGE_PORT;
  const rawHost = typeof source.bindHost === 'string' ? source.bindHost.trim() : '';
  const bindHost = rawHost.length > 0 ? rawHost : DEFAULT_WATCH_BRIDGE_BIND_HOST;
  const token = typeof source.token === 'string' ? source.token.trim() : '';
  return { enabled: isEnabled, port, bindHost, token };
}

type WatchBridgeStartDecision =
  | { shouldStart: true; config: WatchBridgeConfig; tokenHash: string }
  | { shouldStart: false; reason: 'disabled' | 'missing-token' | 'port-clash'; detail: string };

export function decideWatchBridgeStart(
  config: WatchBridgeConfig,
  occupiedPorts: readonly (number | null | undefined)[],
): WatchBridgeStartDecision {
  if (!config.enabled) {
    return { shouldStart: false, reason: 'disabled', detail: 'watchBridge.enabled is false' };
  }
  if (config.token.length < MIN_WATCH_BRIDGE_TOKEN_CHARS) {
    return {
      shouldStart: false,
      reason: 'missing-token',
      detail: `watchBridge.token must be at least ${MIN_WATCH_BRIDGE_TOKEN_CHARS} characters (or set GLIMMERVOID_WATCH_BRIDGE_TOKEN)`,
    };
  }
  const activePorts = occupiedPorts.filter((port): port is number => typeof port === 'number' && port > 0);
  if (activePorts.includes(config.port)) {
    return {
      shouldStart: false,
      reason: 'port-clash',
      detail: `watchBridge.port (${config.port}) clashes with another Glimmervoid listener port`,
    };
  }
  return { shouldStart: true, config, tokenHash: hashSecret(config.token) };
}

export function isWatchTokenAuthorized(headerValue: unknown, expectedTokenHash: string): boolean {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  const candidateHash = hashSecret(headerValue);
  if (candidateHash.length !== expectedTokenHash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(candidateHash, 'utf8'), Buffer.from(expectedTokenHash, 'utf8'));
}

export function sanitizeWatchAscii(text: string | null | undefined, maxLength: number): string {
  let output = '';
  for (const ch of text ?? '') {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      output += ch;
      if (output.length >= maxLength) break;
    }
  }
  return output.trim();
}

function watchStateBadge(rawState: string | null | undefined): WatchBadge {
  const upper = (rawState ?? '').toUpperCase();
  if (upper === 'RUNNING' || upper === 'WORKING') return 'RUN';
  if (upper === 'WAITING' || upper === 'NEEDS_INPUT' || upper === 'ATTENTION') return 'WAIT';
  if (upper === 'FAILED' || upper === 'ERROR') return 'ERR';
  return 'IDLE';
}

export function parseWatchSlotLimit(rawUrl: string): number {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) return MAX_WATCH_SESSIONS;
  const params = new URLSearchParams(rawUrl.slice(queryIndex + 1));
  const rawLimit = Number.parseInt(params.get('limit') ?? '', 10);
  if (!Number.isInteger(rawLimit) || rawLimit < 1) return MAX_WATCH_SESSIONS;
  return Math.min(MAX_WATCH_SESSIONS, rawLimit);
}

export function summarizeWatchSessions(
  sessions: readonly WatchSessionRow[],
  maxSlots: number = MAX_WATCH_SESSIONS,
): string {
  const counts: Record<WatchBadge, number> = { RUN: 0, WAIT: 0, IDLE: 0, ERR: 0 };
  const ranked: Array<{ priority: number; badge: WatchBadge; id: string; name: string; agent: string }> = [];

  for (const session of sessions) {
    const badge = watchStateBadge(session.state);
    counts[badge] += 1;
    const id = sanitizeWatchAscii(session.id, MAX_ID_CHARS);
    const name = sanitizeWatchAscii(session.name, MAX_SLOT_CHARS) || id || 'session';
    const agent = sanitizeWatchAscii(session.agent.toLowerCase(), MAX_AGENT_CHARS);
    ranked.push({ priority: BADGE_PRIORITY[badge], badge, id, name, agent });
  }

  ranked.sort((left, right) => left.priority - right.priority);
  const lines = [
    'protocol=2',
    'status=ok',
    'voice_max_secs=30',
    `voice_stream_max_secs=${MAX_WATCH_VOICE_DURATION_SECS}`,
    'voice_partials=1',
    `running=${counts.RUN}`,
    `waiting=${counts.WAIT}`,
    `idle=${counts.IDLE}`,
    `failed=${counts.ERR}`,
  ];
  const slotLimit = Math.max(1, Math.min(MAX_WATCH_SESSIONS, maxSlots));
  const visible = ranked.slice(0, slotLimit);
  for (let index = 0; index < visible.length; index += 1) {
    const slotNumber = index + 1;
    const entry = visible[index];
    lines.push(`s${slotNumber}_state=${entry.badge}`);
    if (entry.id.length > 0) lines.push(`s${slotNumber}_id=${entry.id}`);
    lines.push(`s${slotNumber}_name=${entry.name}`);
    if (entry.agent.length > 0) {
      lines.push(`s${slotNumber}_agent=${entry.agent}`);
      lines.push(`s${slotNumber}_model=${entry.agent}`);
    }
  }
  lines.push('end=1');
  return `${lines.join('\n')}\n`;
}
