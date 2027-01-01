import crypto from 'node:crypto';

import { PAIR_PATH_PREFIX } from './request-trust.ts';

const PAIRING_TOKEN_IN_LINK = new RegExp(`(?<=${PAIR_PATH_PREFIX})[\\w-]{43}(?![\\w-])`, 'g');

const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000;
const ACTIVITY_CLOCK_SKEW_MS = 60_000;
const DEVICE_IDLE_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DEVICE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

export type RandomBytes = (size: number) => Buffer;

interface RedeemableRecord {
  usedAt?: number | null;
  expiresAt?: number;
  [key: string]: unknown;
}

interface DeviceRecord {
  revokedAt?: number | null;
  createdAt?: number;
  [key: string]: unknown;
}

interface PairingToken {
  token: string;
  tokenHash: string;
  deviceId: string;
  createdAt: number;
  expiresAt: number;
}

interface DeviceCredential {
  id: string;
  secret: string;
  secretHash: string;
  cookieValue: string;
}

interface AuthDecision {
  ok: boolean;
  reason: string | null;
}

function withoutPairingTokens(text: string): string {
  return text.replace(PAIRING_TOKEN_IN_LINK, '<hidden>');
}

function hashSecret(value: unknown): string {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function mintPairingToken({
  now,
  ttlMs = DEFAULT_TOKEN_TTL_MS,
  randomBytes = crypto.randomBytes,
}: { now: number; ttlMs?: number; randomBytes?: RandomBytes }): PairingToken {
  const token = Buffer.from(randomBytes(32)).toString('base64url');
  return { token, tokenHash: hashSecret(token), deviceId: mintDeviceId({ randomBytes }), createdAt: now, expiresAt: now + ttlMs };
}

function decideRedemption({
  record,
  now,
}: { record?: RedeemableRecord | null; now: number }): AuthDecision {
  if (!record) return { ok: false, reason: 'unknown' };
  if (record.usedAt) return { ok: false, reason: 'used' };
  if (typeof record.expiresAt === 'number' && now > record.expiresAt) return { ok: false, reason: 'expired' };
  return { ok: true, reason: null };
}

function mintDeviceId({ randomBytes = crypto.randomBytes }: { randomBytes?: RandomBytes } = {}): string {
  return Buffer.from(randomBytes(8)).toString('base64url');
}

function mintDeviceCredential({ randomBytes = crypto.randomBytes, id = mintDeviceId({ randomBytes }) }: { randomBytes?: RandomBytes; id?: string } = {}): DeviceCredential {
  const secret = Buffer.from(randomBytes(32)).toString('base64url');
  return { id, secret, secretHash: hashSecret(secret), cookieValue: `${id}.${secret}` };
}

function isIdleDevice(createdAt: number, lastSeen: number | undefined, now: number): boolean {
  const lastConnection = lastSeen !== undefined && Number.isFinite(lastSeen) && lastSeen <= now + ACTIVITY_CLOCK_SKEW_MS ? Math.max(createdAt, lastSeen) : createdAt;
  return now - lastConnection > DEVICE_IDLE_LIMIT_MS;
}

function decideDeviceAuth({
  record,
  now,
  maxAgeMs = DEFAULT_DEVICE_MAX_AGE_MS,
  secretMatches,
}: {
  record?: DeviceRecord | null;
  now: number;
  maxAgeMs?: number;
  secretMatches?: unknown;
}): AuthDecision {
  if (!record) return { ok: false, reason: 'unknown' };
  if (record.revokedAt) return { ok: false, reason: 'revoked' };
  if (typeof record.createdAt === 'number' && maxAgeMs > 0 && now - record.createdAt > maxAgeMs) {
    return { ok: false, reason: 'expired' };
  }
  if (secretMatches !== true) return { ok: false, reason: 'bad-secret' };
  return { ok: true, reason: null };
}

const UA_PATTERNS: [RegExp, string][] = [
  [/iphone/i, 'iPhone'],
  [/ipad/i, 'iPad'],
  [/android/i, 'Android'],
  [/mac os x|macintosh/i, 'Mac'],
  [/windows/i, 'Windows'],
  [/cros/i, 'ChromeOS'],
  [/linux/i, 'Linux'],
];

function deviceNameFromUserAgent(ua: unknown): string {
  if (typeof ua !== 'string' || ua.trim() === '') return 'unnamed device';
  for (const [pattern, label] of UA_PATTERNS) {
    if (pattern.test(ua)) return label;
  }
  return 'unnamed device';
}

export { DEFAULT_DEVICE_MAX_AGE_MS, isIdleDevice, hashSecret, mintPairingToken, decideRedemption, mintDeviceCredential, decideDeviceAuth, deviceNameFromUserAgent, withoutPairingTokens };
