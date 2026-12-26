import './support/disable-telemetry.ts';
import './support/git-local-env.ts';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { OWNED_COMMAND_SPECS, parseCommand } from '../server/core/cli-spec-core.ts';
import { runMachineCli } from '../server/machines/machine-cli.ts';
import { BUILT_IN_AGENTS } from '../session/adapters/index.ts';
import { isTerminalKeeperRunning } from '../session/terminal-keeper/keeper-client.ts';
import { AGENT_REPLY_SCHEMAS } from '../shared/contracts/session.ts';
import { HOME_OWNER_KEEPER_FOLDER_NAME } from '../shared/contracts/terminal-keeper.ts';
import { closeSocket } from '../tests/helpers/dashboard-ws.ts';
import { createMachine, editConfig, endTerminalKeeper, mintPairingLink, remoteUrl, startDesktopProcess, stopDesktopProcess } from '../tests/helpers/machine-pair.ts';
import type { Machine } from '../tests/helpers/machine-pair.ts';
import { giveOriginACommit } from '../tests/helpers/placed-children.ts';
import { isolateTranscriptHomes } from '../tests/helpers/transcript-homes.ts';
import { waitFor } from '../tests/helpers/wait-for.ts';
import { seededRandom } from './load-cost/whiteboard-board-generator.ts';
import { connectControl, prepareIsolatedEnvironment } from './support/backend-harness.ts';
import { pathWithoutAgentCommands, refuseReachableHostCommands } from './support/host-isolation.ts';
import { AgentStep, brokenPromises, describeRound, ORDER_PREFIX, planRound, reportOf } from './support/restart-chaos-core.ts';
import type { ChaosRound, MachineRole } from './support/restart-chaos-core.ts';
import { startServiceUnit } from './support/restart-chaos-service.ts';
import type { ServiceUnit } from './support/restart-chaos-service.ts';

const AGENT_PATH = path.join(import.meta.dirname, 'support', 'restart-chaos-agent.ts');
const LEAD_ID = 'home-laptop-notes';
const LINKED_NAME = 'desktop';
const ORIGIN_URL = 'https://github.com/example/shared.git';
const SETTLE_DEADLINE_MS = 60_000;
const KILL_DEADLINE_MS = 3_000;

const AgentReply = z.record(z.string(), z.unknown());
const Options = z.strictObject({ rounds: z.coerce.number().int().positive(), seed: z.coerce.number().int(), keep: z.boolean(), service: z.boolean() });

type Verb = 'spawn' | 'send' | 'read' | 'close' | 'sessions' | 'machines';
type LeadCall = (verb: Verb, body: object) => Promise<Record<string, unknown>>;

type RunningServers = Partial<Record<MachineRole, ChildProcess>>;

interface ChaosPair {
  machines: Record<MachineRole, Machine>;
  servers: RunningServers;
  logPath: string;
  outputLineCount: number;
}

function installChaosAgent(machine: Machine, logPath: string): void {
  const binFolder = path.join(machine.folder, 'bin');
  fs.mkdirSync(binFolder, { recursive: true });
  fs.writeFileSync(path.join(binFolder, 'claude'), `#!/bin/sh\nRESTART_CHAOS_LOG='${logPath}' exec '${process.execPath}' '${AGENT_PATH}' "$@"\n`, { mode: 0o755 });
}

function stepsOf({ logPath }: ChaosPair): AgentStep[] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').slice(0, -1).map((line) => AgentStep.parse(JSON.parse(line)));
}

async function startServer(pair: ChaosPair, role: MachineRole): Promise<void> {
  const server = await startDesktopProcess(pair.machines[role]);
  for (const stream of [server.stdout, server.stderr]) stream?.on('data', (chunk: Buffer) => {
    pair.outputLineCount += chunk.toString('utf8').split('\n').length - 1;
    fs.appendFileSync(path.join(pair.machines[role].folder, 'server.log'), chunk);
  });
  pair.servers[role] = server;
}

async function stopServer(servers: RunningServers, role: MachineRole, signal: ChaosRound['signal']): Promise<void> {
  const server = servers[role];
  if (server !== undefined) await stopDesktopProcess(server, signal);
}

async function linkMachines({ machines: { home, linked } }: ChaosPair): Promise<void> {
  const command = parseCommand(OWNED_COMMAND_SPECS.machine, ['add', LINKED_NAME, remoteUrl(linked), mintPairingLink(linked)]);
  if (command.kind !== 'run') throw new Error(command.text);
  process.env.GLIMMERVOID_PORT = String(home.localPort);
  const exitCode = await runMachineCli(command);
  delete process.env.GLIMMERVOID_PORT;
  if (exitCode !== 0) throw new Error('the two machines could not be linked');
}

async function startLead({ machines: { home } }: ChaosPair): Promise<void> {
  const dashboard = await connectControl(home.localPort);
  dashboard.send(JSON.stringify({ type: 'start-session', id: LEAD_ID }));
  await closeSocket(dashboard);
}

async function preparePair(folder: string, servers: RunningServers): Promise<ChaosPair> {
  const machineFolder = (role: MachineRole) => fs.mkdtempSync(path.join(folder, `${role}-`));
  const home = await createMachine(machineFolder('home'), 'home', ['laptop-notes'], { 'laptop-notes': ORIGIN_URL });
  const linked = await createMachine(machineFolder('linked'), 'linked', ['renderer'], { renderer: ORIGIN_URL });
  const logPath = path.join(folder, 'agent-steps.jsonl');
  for (const machine of [home, linked]) {
    editConfig(machine, (config) => { Object.assign(config, { checkForUpdates: false, sessionMemoryReserveMB: 0, taskTitle: { refiner: { enabled: false } } }); });
    installChaosAgent(machine, logPath);
  }
  giveOriginACommit({ home, desktop: linked });
  return { machines: { home, linked }, servers, logPath, outputLineCount: 0 };
}

function leadCallsOf(pair: ChaosPair): LeadCall {
  return async (verb, body) => {
    const agentUrl = stepsOf(pair).findLast(({ sessionId, step }) => sessionId === LEAD_ID && step === 'launched')?.text;
    if (agentUrl === undefined) throw new Error('the lead has not started');
    const url = new URL(agentUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${verb}`;
    const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${url.searchParams.get('t')}` }, body: JSON.stringify(body) });
    return AgentReply.parse(await reply.json());
  };
}

function createLead(pair: ChaosPair) {
  const call = leadCallsOf(pair);
  const listedNames = async (): Promise<string[]> => {
    const listed = AGENT_REPLY_SCHEMAS.sessions.parse(await call('sessions', {}));
    if (!listed.ok) throw new Error(listed.error);
    return listed.sessions.filter(({ id }) => id !== LEAD_ID).map(({ name }) => name);
  };
  const isLinked = async (): Promise<boolean> => JSON.stringify(await call('machines', {})).includes('"state":"connected"');
  const isReady = async (): Promise<boolean> => isLinked().catch(() => false);
  const spawn = (name: string, machineRole: MachineRole) => call('spawn', { name, prompt: briefOf(name), ...(machineRole === 'linked' ? { machine: LINKED_NAME } : {}) });
  const spawnUntilStarted = async (name: string, machineRole: MachineRole): Promise<string> => {
    const spawned = await spawn(name, machineRole);
    if (typeof spawned.sessionId !== 'string') throw new Error(`${name} could not be spawned: ${JSON.stringify(spawned)}`);
    const childId = spawned.sessionId;
    await waitFor(() => stepsOf(pair).some(({ sessionId, step }) => sessionId === childId && step === 'stopped'), `${name} finished its brief`, SETTLE_DEADLINE_MS);
    return childId;
  };
  const probe = async (childName: string, order: string): Promise<void> => {
    let lastReply: Record<string, unknown> = {};
    let isStillListed = true;
    await waitFor(async () => {
      lastReply = await call('send', { words: [childName, order] });
      isStillListed = (await listedNames()).includes(childName);
      return lastReply.ok === true || !isStillListed;
    }, `${childName} takes a message after the restart`, SETTLE_DEADLINE_MS).catch((error: unknown) => { throw new Error(`${childName} refuses messages: ${JSON.stringify(lastReply)}`, { cause: error }); });
    if (!isStillListed) return;
    await waitFor(() => stepsOf(pair).some(({ sessionId, step, text }) => sessionId === LEAD_ID && step === 'read' && text === reportOf(order)), `the lead has the report of ${childName}`, SETTLE_DEADLINE_MS);
  };
  const closeIfListed = async (childName: string): Promise<void> => {
    await waitFor(async () => {
      if (!(await listedNames()).includes(childName)) return true;
      await call('close', { child: childName, discard: true });
      return false;
    }, `${childName} is closed`, SETTLE_DEADLINE_MS);
  };
  return { call, closeIfListed, isReady, listedNames, probe, spawn, spawnUntilStarted };
}

function briefOf(name: string): string {
  return `Brief of ${name}: wait for orders`;
}

function launchedIds(pair: ChaosPair): string[] {
  return stepsOf(pair).filter(({ step }) => step === 'launched').map(({ sessionId }) => sessionId);
}

async function killAndRestart(pair: ChaosPair, { killedMachine, signal }: ChaosRound, isReady: () => Promise<boolean>): Promise<void> {
  const launchCountBefore = launchedIds(pair).filter((id) => id === LEAD_ID).length;
  const isLeadRelaunched = () => launchedIds(pair).filter((id) => id === LEAD_ID).length > launchCountBefore;
  await stopServer(pair.servers, killedMachine, signal);
  await startServer(pair, killedMachine);
  if (killedMachine === 'home' && signal === 'SIGTERM') await waitFor(isLeadRelaunched, 'the lead comes back', SETTLE_DEADLINE_MS);
  await waitFor(isReady, 'the machines are linked again', SETTLE_DEADLINE_MS);
}

async function runRound(pair: ChaosPair, round: ChaosRound): Promise<string[]> {
  const lead = createLead(pair);
  const requestedName = `round-${round.number}`;
  const childName = `${requestedName} agent`;
  const order = `${ORDER_PREFIX}${round.number}`;
  const spawnedBefore = round.verb === 'spawn' ? null : await lead.spawnUntilStarted(requestedName, round.childMachine);
  const progress = () => stepsOf(pair).length + pair.outputLineCount;
  const progressBefore = progress();
  const requestByVerb = {
    spawn: () => lead.spawn(requestedName, round.childMachine),
    send: () => lead.call('send', { words: [childName, order] }),
    close: () => lead.call('close', { child: childName, discard: true }),
  };
  const answering = requestByVerb[round.verb]().catch((): Record<string, unknown> => ({ ok: false }));
  const { killAfterSteps } = round;
  if (killAfterSteps === null) await answering;
  if (killAfterSteps !== null) await waitFor(() => progress() - progressBefore >= killAfterSteps, 'enough steps', KILL_DEADLINE_MS).catch(() => console.log(`  only ${progress() - progressBefore} steps came`));
  const launchedBefore = launchedIds(pair);
  await killAndRestart(pair, round, lead.isReady);
  const answer = await answering;

  const isListed = (await lead.listedNames()).includes(childName);
  const isAnsweredClose = round.verb === 'close' && answer.ok === true;
  if (isListed && !isAnsweredClose) await lead.probe(childName, `${ORDER_PREFIX}${round.number} probe`);
  const outcome = {
    childId: typeof answer.sessionId === 'string' ? answer.sessionId : spawnedBefore, childName, brief: briefOf(requestedName), order,
    isAnswered: answer.ok === true, signal: round.signal, killedMachine: round.killedMachine, relaunchedIds: launchedIds(pair).slice(launchedBefore.length), listedNames: await lead.listedNames(), steps: stepsOf(pair), leadId: LEAD_ID,
  };
  console.log(`  ${outcome.isAnswered ? 'answered' : 'not answered'}, ${isListed ? 'listed' : 'not listed'} after the restart`);
  await lead.closeIfListed(childName);
  return brokenPromises(round.verb, outcome);
}

async function runRounds(pair: ChaosPair, roundCount: number, seed: number): Promise<number> {
  const nextRandom = seededRandom(seed);
  for (let number = 1; number <= roundCount; number += 1) {
    const round = planRound(number, nextRandom);
    console.log(describeRound(round));
    const broken = await runRound(pair, round);
    if (broken.length === 0) continue;
    console.error(`seed ${seed}, ${describeRound(round)}: ${broken.join('; ')}`);
    return 1;
  }
  console.log(`${roundCount} rounds with seed ${seed}: nothing lost, and nothing repeated but a read that a hard kill cut off`);
  return 0;
}

async function runUnderSystemd(pair: ChaosPair, unit: ServiceUnit): Promise<number> {
  const { home } = pair.machines;
  await startLead(pair);
  const lead = createLead(pair);
  await waitFor(() => lead.listedNames().then(() => true, () => false), 'the lead runs', SETTLE_DEADLINE_MS);
  await lead.spawnUntilStarted('kept', 'home');
  const launchedBefore = launchedIds(pair);
  for (const [name, interrupt] of [['service restart', unit.restart], ['crash', unit.crash]] as const) {
    await interrupt();
    await lead.probe('kept agent', `${ORDER_PREFIX}after a ${name}`);
    if (launchedIds(pair).length > launchedBefore.length) throw new Error(`a ${name} launched an agent again`);
    console.log(`${name}: both agents kept running and took a message`);
  }
  await unit.stop();
  const agentPids = [...new Set(stepsOf(pair).map(({ pid }) => pid))];
  await waitFor(() => agentPids.every((pid) => !fs.existsSync(`/proc/${pid}`)), 'a service stop ends every agent', SETTLE_DEADLINE_MS);
  if (await isTerminalKeeperRunning(path.join(home.folder, 'terminal-keeper', HOME_OWNER_KEEPER_FOLDER_NAME))) throw new Error('a service stop left the terminal keeper running');
  console.log(`service stop: ${agentPids.length} agents and the terminal keeper ended`);
  return 0;
}

function isolateFromHost(folder: string): void {
  process.env.HOME = path.join(folder, 'user-home');
  fs.mkdirSync(process.env.HOME);
  const agentCommandNames = new Set(BUILT_IN_AGENTS.filter(({ tier }) => tier !== 'shell').map(({ adapter }) => adapter.commandName));
  process.env.PATH = pathWithoutAgentCommands(process.env.PATH ?? '', agentCommandNames, (prefix) => fs.mkdtempSync(path.join(folder, prefix)));
  refuseReachableHostCommands(process.env.PATH, agentCommandNames, 'restart-chaos');
  process.env.GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS = '1';
  process.env.GIT_CONFIG_GLOBAL = path.join(folder, 'gitconfig');
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Restart Chaos\n\temail = chaos@example.invalid\n');
  isolateTranscriptHomes(folder);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { rounds: { type: 'string', default: '20' }, seed: { type: 'string', default: '1' }, keep: { type: 'boolean', default: false }, service: { type: 'boolean', default: false } } });
  const { data: options, error: optionsError } = Options.safeParse(values);
  if (options === undefined) {
    console.error(z.prettifyError(optionsError));
    return 1;
  }
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-restart-chaos-')));
  const servers: RunningServers = {};
  const { reservedListener } = await prepareIsolatedEnvironment({ tempDirectory: folder, repoRoots: [], recordSessions: false });
  await new Promise((resolve) => { reservedListener.close(resolve); });
  delete process.env.GLIMMERVOID_PORT;
  isolateFromHost(folder);
  let unit: ServiceUnit | null = null;
  try {
    const pair = await preparePair(folder, servers);
    if (options.service) {
      unit = await startServiceUnit(pair.machines.home);
      return await runUnderSystemd(pair, unit);
    }
    await startServer(pair, 'home');
    await startServer(pair, 'linked');
    await linkMachines(pair);
    await startLead(pair);
    await waitFor(createLead(pair).isReady, 'the lead runs and the machines are linked', SETTLE_DEADLINE_MS);
    return await runRounds(pair, options.rounds, options.seed);
  } finally {
    await unit?.stop();
    for (const role of ['home', 'linked'] as const) await stopServer(servers, role, 'SIGTERM');
    for (const machineFolder of fs.readdirSync(folder)) await endTerminalKeeper({ folder: path.join(folder, machineFolder) });
    if (options.keep) console.log(`kept ${folder}`);
    if (!options.keep) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

process.exitCode = await main();
