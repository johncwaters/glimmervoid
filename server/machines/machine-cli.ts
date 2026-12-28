import type { z } from 'zod';

import { LINKED_MACHINES_ROUTE, MACHINE_CLI_VERSION, MachineListReply, MachineReply, PAGE_TOKEN_HEADER } from '../../shared/contracts/machines.ts';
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

function describeMachine({ entry, state, info, sessions, isPartial, problem, failedSleep }: ListedMachine): string {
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

async function addMachine(ask: Asker, [name, address, pairingLink]: readonly string[]): Promise<Reply<string>> {
  const added = await ask('/add', { name, address, pairingLink }, MachineReply);
  if (!added.ok) return added;
  return { ok: true, value: `Added ${name}.\n${describeMachine(added.value.machine)}` };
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
    case 'add': return addMachine(connected.value, positionals);
    case 'remove': return removeMachine(connected.value, positionals);
    default: return listMachines(connected.value, values.json === true);
  }
}

async function runMachineCli(command: MachineCommand): Promise<number> {
  const answer = await answerCommand(command);
  if (!answer.ok) {
    console.error(withoutControlCharacters(answer.error));
    return 1;
  }
  console.log(answer.value);
  return 0;
}

export { runMachineCli };
