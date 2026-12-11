import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { BUILT_IN_AGENTS } from '../session/adapters/index.ts';
import { clock } from '../shared/clock.ts';
import { spawn } from './child-process-safe.ts';
import { DEFAULT_CONFIG } from './config-store.ts';
import { decideConfigPath, glimmervoidHomeDir } from './core/config-path-core.ts';
import { mergePathEntries, splitPathEntries } from './git/core/dependency-clone-core.ts';
import { createHostUrlOpener, launchDetachedOpener } from './host-url-opener.ts';
import { resolveInstallPath } from './install-path.ts';
import { selfLaunch } from './runtime-paths.ts';
import { serverLogPath } from './server-log-file.ts';
import {
  LAUNCH_DIALOG_TITLE,
  LAUNCH_OPENER_HOLD_MS,
  LAUNCH_STARTING_TEXT,
  appWindowArgv,
  appWindowCandidatesFor,
  notificationCommandsFor,
  OPEN_LINK_REFUSAL_TEXT,
  openRequestFor,
  LAUNCH_PROBE_INTERVAL_MS,
  LAUNCH_PROBE_TIMEOUT_MS,
  classifyProbe,
  PROBE_TIMEOUT_FAILURE_CODE,
  dashboardUrlForPort,
  decideLaunchStep,
  dialogCommandsFor,
  launchFailureText,
} from './core/open-launch-core.ts';
import type { AppWindowCandidate, LaunchPhase, ProbeOutcome, ProbeReply } from './core/open-launch-core.ts';
import { resolveLocalPort } from './core/remote-config.ts';

function configuredPort(): unknown {
  const decided = decideConfigPath(
    { env: process.env, homeDir: glimmervoidHomeDir(os.homedir(), process.env) },
    (candidate) => fs.existsSync(candidate),
  );
  if (!decided.path) return undefined;
  try {
    const config: unknown = JSON.parse(fs.readFileSync(decided.path, 'utf8'));
    if (typeof config !== 'object' || config === null) return undefined;
    return (config as { port?: unknown }).port;
  } catch {
    return undefined;
  }
}

function probeFailureCode(error: unknown): string | null {
  if (error instanceof Error && error.name === 'TimeoutError') return PROBE_TIMEOUT_FAILURE_CODE;
  const cause = error instanceof Error ? error.cause : null;
  if (typeof cause !== 'object' || cause === null) return null;
  const causeCode = (cause as { code?: unknown }).code;
  return typeof causeCode === 'string' ? causeCode : null;
}

async function probeDashboard(dashboardUrl: string): Promise<ProbeOutcome> {
  const reply = await fetch(`${dashboardUrl}/control-token`, { signal: AbortSignal.timeout(LAUNCH_PROBE_TIMEOUT_MS) })
    .then(async (response): Promise<ProbeReply> => ({ kind: 'answered', status: response.status, body: await response.json().catch(() => null) }))
    .catch((error: unknown): ProbeReply => ({ kind: 'failed', failureCode: probeFailureCode(error) }));
  return classifyProbe(reply);
}

async function widenedPathText(): Promise<string> {
  const agentCommandNames = BUILT_IN_AGENTS.map(({ adapter }) => adapter.commandName);
  const { extraPathEntries } = await resolveInstallPath(agentCommandNames);
  return mergePathEntries(splitPathEntries(process.env.PATH ?? ''), extraPathEntries).join(path.delimiter);
}

type StartedServer = { hasExited: () => boolean; release: () => void };

async function startDetachedServer(): Promise<StartedServer> {
  const [launcher, ...launchArguments] = selfLaunch('cli');
  const server = spawn(launcher, launchArguments, {
    env: { ...process.env, PATH: await widenedPathText() },
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  let hasExited = false;
  server.once('exit', () => { hasExited = true; });
  server.once('error', () => { hasExited = true; });
  return { hasExited: () => hasExited, release: () => server.unref() };
}

async function runFirstAvailableCommand(commands: string[][]): Promise<void> {
  for (const [command, ...commandArguments] of commands) {
    const hasShown = await new Promise<boolean>((resolve) => {
      const dialog = spawn(command, commandArguments, { stdio: 'ignore', windowsHide: true });
      dialog.once('error', () => resolve(false));
      dialog.once('exit', (exitCode) => resolve(exitCode === 0));
    });
    if (hasShown) return;
  }
}

async function reportFailure(text: string): Promise<void> {
  console.error(text);
  await runFirstAvailableCommand(dialogCommandsFor(process.platform, LAUNCH_DIALOG_TITLE, text));
}

async function installedAppWindowCandidate(): Promise<AppWindowCandidate | null> {
  for (const candidate of appWindowCandidatesFor({ platform: process.platform, env: process.env, homeDir: os.homedir() })) {
    const isInstalled = await fs.promises.access(candidate.installedPath).then(() => true, () => false);
    if (isInstalled) return candidate;
  }
  return null;
}

async function openAppWindow(dashboardUrl: string): Promise<boolean> {
  const candidate = await installedAppWindowCandidate();
  if (!candidate) return false;
  const [command, ...commandArguments] = appWindowArgv(candidate, dashboardUrl);
  return (await launchDetachedOpener(command, commandArguments)) === 'opened';
}

function reportRunning(dashboardUrl: string): number {
  console.log(`Glimmervoid is running at ${dashboardUrl}`);
  return 0;
}

async function openDashboard(dashboardUrl: string): Promise<number> {
  const keepProcessAliveTimer = setTimeout(() => {}, LAUNCH_OPENER_HOLD_MS);
  const hasOpenedAppWindow = await openAppWindow(dashboardUrl);
  const outcome = hasOpenedAppWindow ? 'opened' : await createHostUrlOpener()(dashboardUrl);
  clearTimeout(keepProcessAliveTimer);
  reportRunning(dashboardUrl);
  return outcome === 'opened' ? 0 : 1;
}

type EnsureServerOutcome =
  | { ok: true; dashboardUrl: string }
  | { ok: false; error: string };

function resolveConfiguredLocalPort(): number {
  return resolveLocalPort({ envPort: process.env.GLIMMERVOID_PORT, configPort: configuredPort(), defaultPort: DEFAULT_CONFIG.port });
}

async function ensureServerRunning(port: number, { quiet = false }: { quiet?: boolean } = {}): Promise<EnsureServerOutcome> {
  const dashboardUrl = dashboardUrlForPort(port);
  let phase: LaunchPhase = 'probing';
  let server: StartedServer | null = null;
  let phaseStartedAtMs = clock.nowMs();
  for (;;) {
    const outcome = await probeDashboard(dashboardUrl);
    const step = decideLaunchStep({ phase, outcome, hasChildExited: server?.hasExited() ?? false, elapsedMs: clock.nowMs() - phaseStartedAtMs });
    if (step.kind === 'start-server') {
      server = await startDetachedServer();
      if (!quiet) void runFirstAvailableCommand(notificationCommandsFor(process.platform, LAUNCH_DIALOG_TITLE, LAUNCH_STARTING_TEXT));
      phase = 'starting';
      phaseStartedAtMs = clock.nowMs();
    }
    if (step.kind === 'open-dashboard') {
      server?.release();
      return { ok: true, dashboardUrl };
    }
    if (step.kind === 'fail') {
      server?.release();
      const error = launchFailureText(step.failure, port, serverLogPath());
      if (!quiet) await reportFailure(error);
      return { ok: false, error };
    }
    await delay(LAUNCH_PROBE_INTERVAL_MS);
  }
}

async function runOpenCli({ link }: { link: string | null }): Promise<number> {
  const openRequest = openRequestFor(link);
  if (openRequest === 'refused') {
    console.error(OPEN_LINK_REFUSAL_TEXT);
    return 1;
  }
  const port = resolveConfiguredLocalPort();
  const ensured = await ensureServerRunning(port);
  if (!ensured.ok) return 1;
  if (openRequest === 'start-only') return reportRunning(ensured.dashboardUrl);
  return openDashboard(ensured.dashboardUrl);
}

export { ensureServerRunning, resolveConfiguredLocalPort, runOpenCli };
