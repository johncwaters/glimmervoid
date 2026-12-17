import { z } from 'zod';
import { antigravityLoginOf } from './keyring-login-core.ts';
import { parseJsonOrNull } from '../../../shared/coerce.ts';

const MIN_REFRESH_LEAD_MS = 5 * 60_000;
const LIFETIME_LEAD_DIVISOR = 5;
const CLI_WINDOW_LEAD_MS = 4 * 60_000;
const AGENTS_REFRESHING_ONLY_NEAR_EXPIRY: readonly string[] = Object.freeze(['claude-code', 'codex']);
const ANTIGRAVITY_REFRESH_LEAD_MS = 8_000;

const ClaudeLogin = z.object({ claudeAiOauth: z.object({ expiresAt: z.number() }) });
const CodexLogin = z.object({ tokens: z.object({ access_token: z.string() }) });
const CodexAccessClaims = z.object({ exp: z.number() });

function nextRefreshAtMs(agent: string, expiresAtMs: number, lifetimeMs: number): number {
  if (agent === 'antigravity') return expiresAtMs - ANTIGRAVITY_REFRESH_LEAD_MS;
  if (AGENTS_REFRESHING_ONLY_NEAR_EXPIRY.includes(agent)) return expiresAtMs - CLI_WINDOW_LEAD_MS;
  return expiresAtMs - Math.max(MIN_REFRESH_LEAD_MS, lifetimeMs / LIFETIME_LEAD_DIVISOR);
}

function codexExpiryAtMs(accessToken: string): number | null {
  const payload = accessToken.split('.')[1];
  if (payload === undefined) return null;
  const claims = CodexAccessClaims.safeParse(parseJsonOrNull(Buffer.from(payload, 'base64url').toString('utf8')));
  return claims.success ? claims.data.exp * 1000 : null;
}

function loginExpiryAtMs(agent: string, loginFileText: string): number | null {
  const login = parseJsonOrNull(loginFileText);
  if (agent === 'claude-code') {
    const claude = ClaudeLogin.safeParse(login);
    return claude.success ? claude.data.claudeAiOauth.expiresAt : null;
  }
  if (agent === 'codex') {
    const codex = CodexLogin.safeParse(login);
    return codex.success ? codexExpiryAtMs(codex.data.tokens.access_token) : null;
  }
  if (agent === 'antigravity') return antigravityLoginOf(loginFileText)?.expiresAtMs ?? null;
  return null;
}

export { loginExpiryAtMs, nextRefreshAtMs };
