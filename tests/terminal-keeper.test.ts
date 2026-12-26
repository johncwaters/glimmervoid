import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { hasHelperStoppedWithin } from '../server/detached-helper.ts';
import { connectTerminalKeeper } from '../session/terminal-keeper/keeper-client.ts';
import { REPLACED_CLOSE_CODE } from '../session/terminal-keeper/keeper.ts';
import type { KeeperTerminal } from '../session/terminal-keeper/keeper-terminal.ts';
import { TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TERMINAL_KEEPER_PROTOCOL_VERSION, TerminalKeeperAddress, terminalKeeperAuthorization } from '../shared/contracts/terminal-keeper.ts';
import { linesOnTerminal, PROGRAM_EXIT_CODE, startProgram } from './helpers/keeper-programs.ts';
import type { PrintingProgram } from './helpers/keeper-programs.ts';
import { waitFor } from './helpers/wait-for.ts';

const KEEPER_STOP_DEADLINE_MS = 10_000;
const EXIT_DEADLINE_MS = 10_000;
const SERVER_STAND_IN_PATH = path.join(import.meta.dirname, 'helpers', 'keeper-programs.ts');
const LONGER_THAN_KEPT: PrintingProgram = { name: 'longer than kept', lineCount: 300_000, exitsBy: 'input' };
const ENDS_WHILE_PAUSED: PrintingProgram = { name: 'ends while paused', lineCount: 95_743, exitsBy: 'itself' };

async function connectOrFail(stateDir: string) {
  const keeper = await connectTerminalKeeper({ stateDir });
  assert.ok(keeper, 'the keeper is reachable');
  return keeper;
}

function connectWithKey(port: number, key: string): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: terminalKeeperAuthorization(key) } });
}

async function keeperAddress(stateDir: string): Promise<TerminalKeeperAddress> {
  return TerminalKeeperAddress.parse(JSON.parse(await fsp.readFile(path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME), 'utf8')));
}

function hasKeeperStopped(stateDir: string): Promise<boolean> {
  return hasHelperStoppedWithin(path.join(stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME), KEEPER_STOP_DEADLINE_MS);
}

async function createStateDir(context: TestContext): Promise<string> {
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-terminal-keeper-'));
  context.after(async () => {
    const address = await keeperAddress(stateDir).catch(() => null);
    if (address !== null) process.kill(address.pid, 'SIGTERM');
    assert.ok(await hasKeeperStopped(stateDir), 'a test leaves no keeper behind');
    await fsp.rm(stateDir, { recursive: true, force: true });
  });
  return stateDir;
}

async function hasRecordedAnExit(stateDir: string, name: string): Promise<boolean> {
  const keeper = await connectOrFail(stateDir);
  const hasExited = keeper.kept().some(({ handover, exit }) => handover === name && exit !== null);
  await keeper.leave();
  return hasExited;
}

async function listenForPrograms(context: TestContext) {
  const listener = net.createServer().listen(0, '127.0.0.1');
  const sockets: net.Socket[] = [];
  listener.on('connection', (socket) => { sockets.push(socket); });
  context.after(() => {
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  const connections = on(listener, 'connection') as AsyncIterableIterator<[net.Socket]>;
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address !== null && typeof address === 'object');

  async function nextProgram(): Promise<[string, net.Socket]> {
    const { value: [socket] } = await connections.next() as IteratorYieldResult<[net.Socket]>;
    const [name] = await once(socket, 'data') as [Buffer];
    return [name.toString('utf8'), socket];
  }

  return { port: String(address.port), nextProgram };
}

function outputUntilExit(terminal: KeeperTerminal): Promise<{ output: string; exitCode: number }> {
  let output = '';
  terminal.onData((text) => { output += text; });
  return new Promise((resolve) => { terminal.onExit(({ exitCode }) => resolve({ output, exitCode })); });
}

function assertSameText(actual: string, expected: string, message: string): void {
  if (actual === expected) return;
  const firstDifference = [...expected].findIndex((character, index) => actual[index] !== character);
  assert.fail(`${message}: ${actual.length} of ${expected.length} characters, first difference at ${firstDifference}: ${JSON.stringify(actual.slice(firstDifference, firstDifference + 40))}`);
}

test('terminals outlive a killed server: the next one gets their notes, every byte once and in order, and their exit codes', async (context) => {
  const stateDir = await createStateDir(context);
  const programs = await listenForPrograms(context);
  const killedServer = spawn(process.execPath, [SERVER_STAND_IN_PATH, stateDir, programs.port, JSON.stringify([LONGER_THAN_KEPT, ENDS_WHILE_PAUSED])], { stdio: ['ignore', 'ignore', 'inherit'] });
  const socketByName = new Map([await programs.nextProgram(), await programs.nextProgram()]);
  killedServer.kill('SIGKILL');
  await once(killedServer, 'exit');

  for (const socket of socketByName.values()) socket.write('print');
  await waitFor(() => hasRecordedAnExit(stateDir, ENDS_WHILE_PAUSED.name), 'the keeper records an exit while no server is connected', EXIT_DEADLINE_MS);

  const nextServer = await connectOrFail(stateDir);
  const terminalByName = new Map(nextServer.kept().map(({ handover, terminalId }) => [handover, nextServer.takeOver(terminalId)]));
  assert.deepEqual([...terminalByName.keys()].sort(), [ENDS_WHILE_PAUSED.name, LONGER_THAN_KEPT.name]);
  const ended = await outputUntilExit(terminalByName.get(ENDS_WHILE_PAUSED.name) as KeeperTerminal);
  assertSameText(ended.output, linesOnTerminal(ENDS_WHILE_PAUSED), 'the last output of a program that ended while nobody read it');
  assert.equal(ended.exitCode, PROGRAM_EXIT_CODE);

  const running = terminalByName.get(LONGER_THAN_KEPT.name) as KeeperTerminal;
  const allOutput = outputUntilExit(running);
  running.write('end');
  const { output, exitCode } = await allOutput;
  assertSameText(output, linesOnTerminal(LONGER_THAN_KEPT), 'output that waited for a reader');
  assert.equal(exitCode, PROGRAM_EXIT_CODE, 'input reaches a terminal that was taken over');

  await nextServer.leave();
  assert.ok(await hasKeeperStopped(stateDir), 'a keeper with no server and no terminal stops');
});

test('a keeper refuses a wrong key, and one that dies, stops or speaks another protocol is replaced and leaves no program behind', async (context) => {
  const stateDir = await createStateDir(context);
  const programs = await listenForPrograms(context);
  const keeper = await connectOrFail(stateDir);
  const { port, pid } = await keeperAddress(stateDir);
  await assert.rejects(once(connectWithKey(port, 'x'.repeat(43)), 'open'), /401/);
  await assert.rejects(startProgram(keeper, programs.port, { ...LONGER_THAN_KEPT, name: '' }, { cols: 0 }), /cols/);

  const orphaned = await startProgram(keeper, programs.port, LONGER_THAN_KEPT);
  await programs.nextProgram();
  const orphanEnd = outputUntilExit(orphaned);
  process.kill(pid, 'SIGKILL');
  await orphanEnd;
  await assert.rejects(startProgram(keeper, programs.port, LONGER_THAN_KEPT), /the terminal keeper is gone/);
  assert.ok(await hasKeeperStopped(stateDir));

  await (await connectOrFail(stateDir)).leave();
  const keeperAfterAStop = await connectOrFail(stateDir);
  await startProgram(keeperAfterAStop, programs.port, LONGER_THAN_KEPT);
  const [, program] = await programs.nextProgram();
  const programEnd = once(program, 'close');
  const { pid: olderPid } = await keeperAddress(stateDir);
  await fsp.writeFile(path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME), JSON.stringify({ protocolVersion: TERMINAL_KEEPER_PROTOCOL_VERSION + 1, pid: olderPid }));
  const newerKeeper = await connectOrFail(stateDir);
  await programEnd;
  assert.deepEqual(newerKeeper.kept(), []);

  const newerAddress = await keeperAddress(stateDir);
  assert.notEqual(newerAddress.pid, olderPid);
  const replacedServer = connectWithKey(newerAddress.port, newerAddress.key);
  await once(replacedServer, 'open');
  const replacement = once(replacedServer, 'close') as Promise<[number]>;
  await connectOrFail(stateDir);
  assert.equal((await replacement)[0], REPLACED_CLOSE_CODE);
});
