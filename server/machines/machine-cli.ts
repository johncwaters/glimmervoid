import http from 'node:http';
import type { z } from 'zod';

import { LINKED_MACHINES_ROUTE, MACHINE_CLI_VERSION, MachineListReply, MachineReply, PAGE_TOKEN_HEADER } from '../../shared/contracts/machines.ts';
import type { MachineLinkBackOutcome } from '../../shared/contracts/machine-link-back.ts';
import type { ListedMachine } from '../../shared/contracts/machines.ts';
import { isRecord } from '../../shared/coerce.ts';
import { errorMessage } from '../../shared/text.ts';
import { renderTable } from '../core/ascii-figure-core.ts';
import { ensureServerRunning, resolveConfiguredLocalPort } from '../open-cli.ts';
import { readControlToken } from '../start-cli.ts';
import { withoutControlCharacters } from './core/machine-link-core.ts';

interface MachineCommand {
  commandPath: readonly string[];
  positionals: readonly string[];
  values: Readonly<Record<string, string | boolean | undefined>>;
}

type Reply<T> = { ok: true; value: T } | { ok: false; error: string };
type Asker = <T>(path: string, body: object | null, replySchema: z.ZodType<T>) => Promise<Reply<T>>;

async function connectToServer(): Promise<Reply<Asker>> {
  const ensured = await ensureServerRunning(resolveConfiguredLocalPort(), { quiet: true });
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const { dashboardUrl } = ensured;
  const tokenReply = await readControlToken(dashboardUrl);
  if (!tokenReply.ok) return { ok: false, error: tokenReply.error };
  const headers = { 'content-type': 'application/json', [PAGE_TOKEN_HEADER]: tokenReply.token };
  const ask: Asker = async (path, body, replySchema) => {
    try {
      const response = await fetch(`${dashboardUrl}${LINKED_MACHINES_ROUTE}${path}?v=${MACHINE_CLI_VERSION}`, body === null ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) });
      const reply: unknown = await response.json().catch(() => null);
      const parsed = replySchema.safeParse(reply);
      if (response.ok && parsed.success) return { ok: true, value: parsed.data };
      if (isRecord(reply) && typeof reply.error === 'string') return { ok: false, error: reply.error };
      return { ok: false, error: `The running Glimmervoid does not know this command (HTTP ${response.status}). Restart it to finish an update.` };
    } catch (error) {
      return { ok: false, error: `Could not reach Glimmervoid at ${dashboardUrl}: ${errorMessage(error)}` };
    }
  };
  return { ok: true, value: ask };
}

function describeMachine({ entry: listedEntry, state, info, sessions, isPartial, problem, failedSleep }: ListedMachine): string {
  const entry = { ...listedEntry, url: listedEntry.url ?? 'dialed in' };
  const version = info === null ? 'unknown' : `${info.build}, link protocol ${info.protocol}`;
  const sessionRows = sessions.map((session) => [
    session.name,
    session.needsOperator ? `${session.state}, needs you` : session.state,
    session.projectName,
  ].map(withoutControlCharacters));
  return [
    renderTable({ title: entry.name, rows: [['Address', entry.url], ['State', state], ['Build', version], ['Sessions', String(sessions.length)]].map((row) => row.map(withoutControlCharacters)) }),
    ...(problem === null ? [] : [withoutControlCharacters(`${entry.name} ${problem}`)]),
    ...(failedSleep === null ? [] : [`${withoutControlCharacters(entry.name)} was not put to sleep: ${failedSleep}.`]),
    ...(isPartial ? [`Only some of the sessions on ${withoutControlCharacters(entry.name)} are listed here.`] : []),
    ...(sessionRows.length === 0 ? [] : [renderTable({ title: `${entry.name} sessions`, rows: sessionRows })]),
  ].join('\n');
}

async function listMachines(ask: Asker, isJson: boolean): Promise<Reply<string>> {
  const listed = await ask('', null, MachineListReply);
  if (!listed.ok) return listed;
  if (isJson) return { ok: true, value: JSON.stringify(listed.value, null, 2) };
  if (listed.value.machines.length === 0) return { ok: true, value: 'No machine is linked. Run glimmervoid pair on the other machine, then glimmervoid machine add <name> <address> <pairing link> here.' };
  return { ok: true, value: listed.value.machines.map(describeMachine).join('\n\n') };
}

function describeLinkBack(name: string, linkBack: MachineLinkBackOutcome | undefined): string[] {
  if (linkBack === undefined) return [];
  if (linkBack.ok) return [`${name} is linked back to this machine, so it can follow and start sessions here.`];
  return [withoutControlCharacters(`${name} has no link back to this machine: ${linkBack.problem}. To link it by hand, run glimmervoid pair here, then glimmervoid machine add there.`)];
}

async function addMachine(ask: Asker, [name, address, pairingLink]: readonly string[], isOneWay: boolean): Promise<Reply<string>> {
  const added = await ask('/add', { name, address, pairingLink, ...(isOneWay ? { isOneWay } : {}) }, MachineReply);
  if (!added.ok) return added;
  const { linkBack, machine } = added.value;
  return { ok: true, value: [`Added ${name}.`, ...describeLinkBack(name, linkBack), describeMachine(machine)].join('\n') };
}

async function removeMachine(ask: Asker, [name]: readonly string[]): Promise<Reply<string>> {
  const removed = await ask('/remove', { name }, MachineReply);
  if (!removed.ok) return removed;
  const { entry } = removed.value.machine;
  return { ok: true, value: `Removed ${entry.name}. Its sessions keep running there. Its pairing there stays until you revoke it: run glimmervoid pair --list on ${entry.name}.` };
}

async function answerCommand({ commandPath, positionals, values }: MachineCommand): Promise<Reply<string>> {
  const connected = await connectToServer();
  if (!connected.ok) return connected;
  switch (commandPath.at(-1)) {
    case 'add': return addMachine(connected.value, positionals, values['one-way'] === true);
    case 'remove': return removeMachine(connected.value, positionals);
    default: return listMachines(connected.value, values.json === true);
  }
}

function listenOnLoopbackZero(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
}

async function dialHomeMachine(positionals: readonly string[], isEphemeral: boolean): Promise<number> {
  const [name = '', homeUrl = '', pairingLink] = positionals;
  const { createBackend } = await import('../backend/backend.ts');
  const localServer = http.createServer();
  const backend = createBackend(localServer, { staticDir: null, localPort: 0 });
  localServer.on('request', backend.app);
  await listenOnLoopbackZero(localServer);
  const stopLocalServer = async (): Promise<void> => {
    const shutdownOutcome = backend.shutdown();
    await Promise.allSettled([...shutdownOutcome.reaps, ...shutdownOutcome.stoppers.map((entry) => entry.promise)]);
    localServer.closeAllConnections();
    await new Promise<void>((resolve) => { localServer.close(() => resolve()); });
  };
  const dialed = await backend.dialHome({
    name, homeUrl, pairingLink: pairingLink ?? null, isEphemeral,
    onStateChange: (phase, detail) => {
      const suffix = detail ? ` (${withoutControlCharacters(detail)})` : '';
      console.log(`[hand ${withoutControlCharacters(name)}] ${phase}${suffix}`);
    },
  });
  if (!dialed.ok) {
    console.error(withoutControlCharacters(dialed.error));
    await stopLocalServer();
    return 1;
  }
  const stopHand = (): void => { dialed.hand.stop().catch((stopError: unknown) => console.error(errorMessage(stopError))); };
  process.once('SIGINT', stopHand);
  process.once('SIGTERM', stopHand);
  try {
    const finished = await dialed.hand.done;
    if (finished.exitCode !== 0) console.error(withoutControlCharacters(finished.reason));
    return finished.exitCode;
  } finally {
    process.off('SIGINT', stopHand);
    process.off('SIGTERM', stopHand);
    await stopLocalServer();
  }
}

async function runMachineCli(command: MachineCommand): Promise<number> {
  if (command.commandPath.at(-1) === 'dial') {
    return dialHomeMachine(command.positionals, command.values.ephemeral === true);
  }
  const answer = await answerCommand(command);
  if (!answer.ok) {
    console.error(withoutControlCharacters(answer.error));
    return 1;
  }
  console.log(answer.value);
  return 0;
}

export { runMachineCli };
