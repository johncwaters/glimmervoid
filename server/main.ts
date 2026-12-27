import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import { isIPv6 } from 'node:net';

import { createBackend, startBackendLinks } from './backend/backend.ts';
import { glimmervoidHomeDir } from './config-store.ts';
import { parseCommandLine } from './core/command-line-core.ts';
import { decideConfigPath } from './core/config-path-core.ts';
import { decideBindHost } from './core/remote-config.ts';
import { FIRST_RUN_NOTICE } from './core/telemetry-core.ts';
import { buildTitleClearSequence, buildTitleSequence } from './core/terminal-title.ts';
import { placeDesktopIconOnFirstStart } from './desktop-shortcut.ts';
import { sweepOrphanedHostScratch } from './host-scratch.ts';
import { createHostUrlOpener } from './host-url-opener.ts';
import { registerBootPackAgents } from './packs/register-boot-pack-agents.ts';
import { isServiceRestartingSync } from '../session/systemd-user.ts';
import { errorMessage } from '../shared/text.ts';

const bind = decideBindHost({
  envHost: process.env.GLIMMERVOID_HOST,
  insecureBind: process.env.GLIMMERVOID_INSECURE_BIND === '1',
});
if (!bind.allowed) {
  console.error(`Refusing to bind ${bind.host}: Glimmervoid has no authentication on the local listener.`);
  console.error('Use remote mode (config.remote) behind a reverse proxy, or set GLIMMERVOID_INSECURE_BIND=1 if you truly mean it.');
  process.exit(1);
}

const isHeadless = process.env.GLIMMERVOID_HEADLESS === '1';
const HEADLESS_ANSWER = 'This Glimmervoid runs headless and serves no dashboard. Open its sessions from the Glimmervoid it is linked to.';

const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 });

const isFirstStart = decideConfigPath({ env: process.env, homeDir: glimmervoidHomeDir() }, (candidate) => fs.existsSync(candidate)).path === null;

function isBootRefusal(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (!('glimmervoidBoot' in error)) return false;
  return error.glimmervoidBoot === true;
}

function createBackendOrExit(): ReturnType<typeof createBackend> {
  try {
    return createBackend(server, { staticDir: isHeadless ? null : 'auto', downloadUpdatesInBackground: true, exit: exitWithClearedTerminalTitle });
  } catch (err) {
    if (!isBootRefusal(err)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

await registerBootPackAgents();
const backend = createBackendOrExit();

const { requestShutdown, port, app, telemetry, version } = backend;
if (isHeadless) app.use((_request, response) => { response.status(404).type('text').send(HEADLESS_ANSWER); });
server.on('request', app);

function writeTerminalTitle(sequence: string): void {
  if (!process.stdout.isTTY) return;
  process.stdout.write(sequence);
}

function listeningPort(target: Server, fallback: number): number {
  const address = target.address();
  if (address === null || typeof address === 'string') return fallback;
  return address.port;
}

function isPortInUse(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
}

function isBrowserOpenSkipped(): boolean {
  const commandLine = parseCommandLine(process.argv.slice(2));
  if (commandLine.kind !== 'server') return true;
  return commandLine.isBrowserOpenSkipped;
}

async function openDashboardOnFirstStart(dashboardUrl: string): Promise<boolean> {
  if (isHeadless || !isFirstStart || !process.stdout.isTTY || isBrowserOpenSkipped()) return false;
  return (await createHostUrlOpener()(dashboardUrl)) === 'opened';
}

function indentLines(text: string): string {
  return text.split('\n').map((line) => `  ${line}`).join('\n');
}

function dashboardUrlHost(bindHost: string): string {
  if (bindHost === '127.0.0.1') return 'localhost';
  if (isIPv6(bindHost)) return `[${bindHost}]`;
  return bindHost;
}

async function printStartupBanner(boundPort: number): Promise<void> {
  const dashboardHost = dashboardUrlHost(bind.host);
  const dashboardUrl = `http://${dashboardHost}:${boundPort}`;
  const isDashboardOpened = await openDashboardOnFirstStart(dashboardUrl);
  console.log(`\n  GLIMMERVOID ${version}\n`);
  console.log(isHeadless ? `  Headless on ${dashboardUrl}: no dashboard, linked machines only` : `  Open ${dashboardUrl}${isDashboardOpened ? '  opened in your browser' : ''}`);
  if (await telemetry.consumeFirstRunNotice()) console.log(`\n${indentLines(FIRST_RUN_NOTICE)}`);
  console.log('\n  Ctrl+C stops the server.\n');
}

server.on('error', (err) => {
  if (isPortInUse(err)) {
    console.error(`Port ${port} is already in use, by another Glimmervoid or another server such as a dev server. Stop that process, or start Glimmervoid with --port <number>.`);
    process.exit(1);
  }
  throw err;
});

server.listen(port, bind.host, () => {
  const boundPort = listeningPort(server, port);
  void printStartupBanner(boundPort).then(() => (isHeadless ? undefined : placeDesktopIconOnFirstStart())).catch((error: unknown) => {
    console.warn(`Desktop icon placement failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  sweepOrphanedHostScratch().catch((error: unknown) => {
    console.warn(`Leftover scratch sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  telemetry.capture('app_started', { is_first_start: isFirstStart });
  writeTerminalTitle(buildTitleSequence(`glimmervoid :${boundPort}`));
  startBackendLinks(backend).catch((error: unknown) => {
    if (isPortInUse(error)) {
      console.error(`Remote listener port ${backend.remote.configuredPort} is already in use. Stop the process holding it, or set a free port in remote.port in config.json.`);
      process.exit(1);
    }
    throw error;
  });
  if (bind.reason === 'insecure-bind') {
    console.warn(`WARNING: bound ${bind.host} with GLIMMERVOID_INSECURE_BIND=1 - this listener has NO authentication.`);
  }
});

function exitWithClearedTerminalTitle(code?: number): never {
  writeTerminalTitle(buildTitleClearSequence());
  process.exit(code);
}

async function shutDownOn(signal: string): Promise<void> {
  const keepsAgents = signal === 'SIGTERM' && isServiceRestartingSync();
  console.log(`\n${signal} received - ${keepsAgents ? 'restarting, agents keep running' : 'shutting down'}...`);
  await requestShutdown({ keepsAgents });
}

function handleShutdownSignal(signal: string): void {
  shutDownOn(signal).catch((error: unknown) => {
    console.error(`Shutdown failed: ${errorMessage(error)}`);
    exitWithClearedTerminalTitle(1);
  });
}

process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
process.on('SIGBREAK', () => handleShutdownSignal('SIGBREAK'));
process.on('SIGHUP', () => handleShutdownSignal('SIGHUP'));
