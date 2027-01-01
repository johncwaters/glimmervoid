import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { hasHelperStoppedWithin } from '../server/detached-helper.ts';
import { connectTerminalKeeper } from '../session/terminal-keeper/keeper-client.ts';
import { createTerminalKeeperConnection } from '../session/terminal-keeper/keeper-connection.ts';
import { Session } from '../session/sessions.ts';
import { keepThroughRestarts } from '../session/session-takeover.ts';
import { REPLACED_CLOSE_CODE } from '../session/terminal-keeper/keeper.ts';
import type { KeeperTerminal } from '../session/terminal-keeper/keeper-terminal.ts';
import { encodeTerminalBytes, TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TERMINAL_KEEPER_PROTOCOL_VERSION, TerminalKeeperAddress, terminalKeeperAuthorization, TerminalKeeperReport, TerminalKeeperRequest } from '../shared/contracts/terminal-keeper.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { linesOnTerminal, PROGRAM_EXIT_CODE, startProgram } from './helpers/keeper-programs.ts';
import type { PrintingProgram } from './helpers/keeper-programs.ts';
import { waitFor } from './helpers/wait-for.ts';
import { digestOf } from './helpers/wire-shape-digest.ts';

const KEEPER_STOP_DEADLINE_MS = 10_000;
const EXIT_DEADLINE_MS = 10_000;
const SERVER_STAND_IN_PATH = path.join(import.meta.dirname, 'helpers', 'keeper-programs.ts');
const IMPATIENT_KEEPER_PATH = path.join(import.meta.dirname, 'helpers', 'impatient-keeper.ts');
const SHORT_ABSENCE_LIMIT_MS = 2000;
const LONGER_THAN_KEPT: PrintingProgram = { name: 'longer than kept', lineCount: 300_000, exitsBy: 'input' };
const ENDS_AT_ONCE: PrintingProgram = { name: 'ends at once', lineCount: 1, exitsBy: 'itself' };
const SHIPPED_PROTOCOL = { version: 1, digest: 'ad9219f9fc3f8f5e' };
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

async function createStateDir(context: TestContext, folderName = ''): Promise<string> {
  const stateDir = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-terminal-keeper-')), folderName);
  await fsp.mkdir(stateDir, { recursive: true });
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

  const messageBytes = (['output', 'input', 'read-up-to'] as const).map((kind) => encodeTerminalBytes({ kind, terminalNumber: 0x01020304, offset: 0x0a0b0c0d0e, bytes: Buffer.from('bytes') }).toString('hex'));
  const digest = digestOf(z.tuple([TerminalKeeperAddress, TerminalKeeperRequest, TerminalKeeperReport, z.literal(messageBytes)]));
  assert.deepEqual({ version: TERMINAL_KEEPER_PROTOCOL_VERSION, digest }, SHIPPED_PROTOCOL, 'a changed keeper message raises TERMINAL_KEEPER_PROTOCOL_VERSION, or a keeper from an older release is never replaced');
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

test('a server that starts after a killed one ends the programs that one left, even when it starts no session itself', async (context) => {
  const port = await reserveFreePort();
  const stateDir = await createStateDir(context, String(port));
  const programs = await listenForPrograms(context);
  const killedServer = spawn(process.execPath, [SERVER_STAND_IN_PATH, stateDir, programs.port, JSON.stringify([LONGER_THAN_KEPT])], { stdio: ['ignore', 'ignore', 'inherit'] });
  const [, program] = await programs.nextProgram();
  const programEnd = once(program, 'close', { signal: AbortSignal.timeout(EXIT_DEADLINE_MS) });
  killedServer.kill('SIGKILL');
  await once(killedServer, 'exit');

  const dashboardServer = http.createServer();
  const connection = createTerminalKeeperConnection({ keepersFolder: path.dirname(stateDir), ownsHome: false, dashboardServer, agentServer: dashboardServer });
  await listenOnLoopback(dashboardServer, port);
  context.after(() => closeServer(dashboardServer));
  await connection.takeOverRunning(new Map());
  await programEnd;
  await connection.stop();
  assert.ok(await hasKeeperStopped(stateDir), 'a stop leaves no keeper behind');
});

test('programs outlive their server only for a while, and not at all when it said it stops for good', async (context) => {
  const stateDir = await createStateDir(context);
  const programs = await listenForPrograms(context);
  const impatientKeeper = spawn(process.execPath, [IMPATIENT_KEEPER_PATH, stateDir, String(SHORT_ABSENCE_LIMIT_MS)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(impatientKeeper.stdout, 'data');
  impatientKeeper.stdout.destroy();
  const firstServer = await connectOrFail(stateDir);
  await startProgram(firstServer, programs.port, LONGER_THAN_KEPT);
  const [, orphan] = await programs.nextProgram();
  const orphanEnd = once(orphan, 'close', { signal: AbortSignal.timeout(EXIT_DEADLINE_MS) });
  await firstServer.leave();
  const nextServer = await connectOrFail(stateDir);
  await once(AbortSignal.timeout(SHORT_ABSENCE_LIMIT_MS + 500), 'abort');
  assert.deepEqual(nextServer.kept().map(({ exit }) => exit), [null]);
  assert.equal(orphan.destroyed, false, 'a server that is back in time keeps the program');
  await nextServer.leave();
  await orphanEnd;
  assert.ok(await hasKeeperStopped(stateDir), 'a keeper no server returns to stops');

  const stoppingServer = await connectOrFail(stateDir);
  await startProgram(stoppingServer, programs.port, LONGER_THAN_KEPT);
  const [, left] = await programs.nextProgram();
  const leftEnd = once(left, 'close', { signal: AbortSignal.timeout(EXIT_DEADLINE_MS) });
  stoppingServer.endWithServer();
  await stoppingServer.leave();
  await leftEnd;
  assert.ok(await hasKeeperStopped(stateDir), 'a server cut off while it stops leaves nothing running');
});

test('a terminal resized while its program starts runs at the new size', async (context) => {
  const stateDir = await createStateDir(context);
  const keeper = await connectOrFail(stateDir);
  const printSize = "const print = () => console.log(process.stdout.getWindowSize().join(' ')); print(); process.stdout.on('resize', print); process.stdin.resume();";
  const session = new Session({ id: 'resized-while-starting', name: 'resized-while-starting', path: stateDir });
  context.after(() => keeper.leave());
  context.after(() => session.kill());
  keepThroughRestarts(session, {
    connect: async () => ({
      ...keeper,
      spawn: (request) => {
        const spawning = keeper.spawn({ ...request, file: process.execPath, args: ['-e', printSize] });
        session.resize(100, 30);
        return spawning;
      },
    }),
    pendingTakeover: () => null,
  });
  await session.start();
  await waitFor(() => session.getScreenSnapshot().data.includes('100 30'), 'the program sees 100 columns and 30 rows', EXIT_DEADLINE_MS);
});

test('a program that ends before the server reads its output is heard to end after that output', async (context) => {
  const stateDir = await createStateDir(context);
  const programs = await listenForPrograms(context);
  const keeper = await connectOrFail(stateDir);
  const heard: string[] = [];
  const quick = await startProgram(keeper, programs.port, ENDS_AT_ONCE);
  quick.onExit(({ exitCode }) => heard.push(`exit ${exitCode}`));
  const [, quickProgram] = await programs.nextProgram();
  const quickEnd = once(quickProgram, 'close');
  quickProgram.write('print');
  await quickEnd;
  const later = await startProgram(keeper, programs.port, ENDS_AT_ONCE);
  const [, laterProgram] = await programs.nextProgram();
  laterProgram.write('print');
  await outputUntilExit(later);

  assert.equal(heard.length, 0);
  quick.onData((text) => heard.push(text));
  assert.deepEqual(heard, [linesOnTerminal(ENDS_AT_ONCE)]);
  await Promise.resolve();
  assert.deepEqual(heard, [linesOnTerminal(ENDS_AT_ONCE), `exit ${PROGRAM_EXIT_CODE}`]);
  await keeper.leave();
});

async function serveAs(context: TestContext, name: string) {
  const calls: string[] = [];
  const server = http.createServer((request, response) => {
    let bodyLength = 0;
    request.on('data', (bytes: Buffer) => { bodyLength += bytes.length; });
    request.once('end', () => {
      const unheardMark = request.headers['x-glimmervoid-unheard'] === undefined ? '' : ' unheard';
      calls.push(`${request.url} ${bodyLength}${unheardMark}`);
      response.end(name);
    });
  });
  const port = await listenOnLoopback(server);
  context.after(async () => { if (server.listening) await closeServer(server); });
  return { calls, server, port };
}

async function callAndHangUp(doorPort: number, callPath: string, body = 'body'): Promise<void> {
  const caller = net.connect(doorPort, '127.0.0.1');
  caller.end(`POST ${callPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  caller.resume();
  await once(caller, 'close', { signal: AbortSignal.timeout(EXIT_DEADLINE_MS) });
}

test('calls of agents wait for the next server, run once each, and one whose caller gave up runs only when it reports a hook', async (context) => {
  const stateDir = await createStateDir(context);
  const programs = await listenForPrograms(context);
  const keeper = await connectOrFail(stateDir);
  await startProgram(keeper, programs.port, LONGER_THAN_KEPT);
  const { doorPort } = keeper;
  const call = async (callPath: string, body = 'body'): Promise<string> => (await fetch(`http://127.0.0.1:${doorPort}${callPath}`, { method: 'POST', body, signal: AbortSignal.timeout(EXIT_DEADLINE_MS) })).text();
  const firstServer = await serveAs(context, 'first');
  keeper.serveAgents(firstServer.port);
  assert.equal(await call('/agent/one/read'), 'first');
  const slowServer = http.createServer();
  const slowPort = await listenOnLoopback(slowServer);
  keeper.serveAgents(slowPort);
  const slowRequest = once(slowServer, 'request') as Promise<[http.IncomingMessage, http.ServerResponse]>;
  const slowAnswer = call('/hook/running-at-the-restart');
  const [, slowResponse] = await slowRequest;
  let isHeld = false;
  const held = keeper.holdAgents().then(() => { isHeld = true; });
  const answerAfterHold = call('/hook/asked-while-held');
  await call('/agent/refused-at-once/show', 'x'.repeat(9 * 1024 * 1024)).catch(() => '');
  assert.equal(isHeld, false, 'agents are held once the running call is answered');
  slowResponse.setHeader('connection', 'close').end('slow');
  assert.equal(await slowAnswer, 'slow');
  await held;
  keeper.serveAgents(firstServer.port);
  assert.equal(await answerAfterHold, 'first', 'a call made while agents are held waits for the next server');
  await closeServer(slowServer);
  firstServer.server.closeAllConnections();
  await closeServer(firstServer.server);
  await callAndHangUp(doorPort, '/hook/asked-after-the-server-closed');
  await keeper.leave();

  await callAndHangUp(doorPort, '/hook/given-up');
  const largeBody = 'x'.repeat(3 * 1024 * 1024);
  await callAndHangUp(doorPort, '/agent/given-up/send', largeBody);
  const refusal = await call('/agent/too-large/show', 'x'.repeat(9 * 1024 * 1024)).catch((error: unknown) => (error instanceof Error && error.name === 'TimeoutError' ? 'waited' : ''));
  assert.equal(refusal, '', 'a call too large to keep is refused at once');
  const answers = Promise.all([call('/hook/waits'), call('/agent/two/spawn', largeBody)]);
  const nextKeeper = await connectOrFail(stateDir);
  assert.equal(nextKeeper.doorPort, doorPort);
  const nextServer = await serveAs(context, 'next');
  nextKeeper.serveAgents(nextServer.port);

  assert.deepEqual(await answers, ['next', 'next']);
  assert.equal(await call('/agent/three/read'), 'next');
  assert.deepEqual(firstServer.calls, ['/agent/one/read 4', '/hook/asked-while-held 4']);
  assert.deepEqual(nextServer.calls.slice(0, 2), ['/hook/asked-after-the-server-closed 4 unheard', '/hook/given-up 4 unheard']);
  assert.deepEqual(nextServer.calls.slice(2).toSorted(), [`/agent/two/spawn ${largeBody.length}`, '/agent/three/read 4', '/hook/waits 4'].toSorted());
  await nextKeeper.leave();
});
