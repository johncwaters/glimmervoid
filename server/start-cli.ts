import fs from 'node:fs';
import path from 'node:path';
import { CONTROL_TOKEN_ROUTE, PAGE_TOKEN_HEADER } from '../shared/contracts/machines.ts';
import { errorMessage } from '../shared/text.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from './core/open-launch-core.ts';
import { ensureServerRunning, resolveConfiguredLocalPort } from './open-cli.ts';

type StartCliOptions = {
  project?: string;
  name?: string;
  agent?: string;
  prompt: string;
};

const OWNER_NAME_REPOSITORY = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

function resolveCliProject(rawProject: string | undefined): string {
  const trimmed = rawProject?.trim() ?? '';
  if (trimmed.length === 0) return process.cwd();
  const resolvedFromCwd = path.resolve(trimmed);
  const isLocalFolder = fs.statSync(resolvedFromCwd, { throwIfNoEntry: false })?.isDirectory() ?? false;
  if (!isLocalFolder && OWNER_NAME_REPOSITORY.test(trimmed)) return trimmed;
  return resolvedFromCwd;
}

async function readControlToken(dashboardUrl: string): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  try {
    const response = await fetch(`${dashboardUrl}${CONTROL_TOKEN_ROUTE}`, { signal: AbortSignal.timeout(LAUNCH_PROBE_TIMEOUT_MS) });
    const body = await response.json().catch(() => null) as { token?: unknown; error?: unknown } | null;
    if (response.ok && typeof body?.token === 'string' && body.token.length > 0) {
      return { ok: true, token: body.token };
    }
    const reason = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `Glimmervoid refused ${CONTROL_TOKEN_ROUTE} (HTTP ${response.status})`;
    return { ok: false, error: reason };
  } catch (error: unknown) {
    return { ok: false, error: `Could not reach Glimmervoid at ${dashboardUrl}: ${errorMessage(error)}` };
  }
}

async function postStartSession(dashboardUrl: string, token: string, options: StartCliOptions): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
  const payload: Record<string, string> = {
    project: resolveCliProject(options.project),
    prompt: options.prompt,
  };
  if (options.name !== undefined && options.name.trim().length > 0) payload.name = options.name.trim();
  if (options.agent !== undefined && options.agent.trim().length > 0) payload.agent = options.agent.trim();
  try {
    const response = await fetch(`${dashboardUrl}/start-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PAGE_TOKEN_HEADER]: token },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => null) as { ok?: unknown; sessionId?: unknown; error?: unknown } | null;
    if (response.ok && body?.ok === true && typeof body.sessionId === 'string' && body.sessionId.length > 0) {
      return { ok: true, sessionId: body.sessionId };
    }
    const reason = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `Glimmervoid refused to start the session (HTTP ${response.status})`;
    return { ok: false, error: reason };
  } catch (error: unknown) {
    return { ok: false, error: `Could not reach Glimmervoid at ${dashboardUrl}: ${errorMessage(error)}` };
  }
}

async function runStartCli(options: StartCliOptions): Promise<number> {
  const port = resolveConfiguredLocalPort();
  const ensured = await ensureServerRunning(port, { quiet: true });
  if (!ensured.ok) {
    console.error(ensured.error);
    return 1;
  }
  const tokenReply = await readControlToken(ensured.dashboardUrl);
  if (!tokenReply.ok) {
    console.error(tokenReply.error);
    return 1;
  }
  const started = await postStartSession(ensured.dashboardUrl, tokenReply.token, options);
  if (!started.ok) {
    console.error(started.error);
    return 1;
  }
  console.log(started.sessionId);
  return 0;
}

export { readControlToken, runStartCli };
