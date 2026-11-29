import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { closeSocket, dashboardClient, openRecordingSocket, waitForMessage } from '../helpers/dashboard-ws.ts';
import { startServer } from './support/server-process.ts';
import { createPinnedArchiveStore, hostKey } from '../../server/pinned-archive.ts';
import { PinnedArchive } from '../../shared/contracts/pinned-archive.ts';
import adapterArchivesJson from '../../session/acp-adapter-archives.json' with { type: 'json' };

const SCENARIO_SEEDS = ['session/drivers/acp-agents.ts', 'session/drivers/acp-driver.ts', 'session/core/acp-agents-core.ts', 'server/pinned-archive.ts', 'session/acp-adapter-archives.json'];

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FAKE_ACP_AGENT_PATH = path.join(REPO_ROOT, 'harness', 'browser', 'fake-acp-agent.ts');
const CLAUDE_CODE_AGENT_ID = 'claude-code';
const READY_MARKER = '.glimmervoid-ready';
const PIN_HASH_LENGTH = 12;
const NODE_TOOL_NAMES = ['node', 'npm', 'npx'];
const SERVER_TOOL_NAMES = ['git'];
const UNREACHABLE_PROXY = 'http://127.0.0.1:9';
const FIRST_PROMPT = 'Say hello from a host with no Node.';
const FAKE_AGENT_REPLY = 'Done.';
const FIRST_TURN_DEADLINE_MS = 60_000;
const BETWEEN_TURN_STATES = new Set(['IDLE', 'COMPLETE']);

interface ControlFrame {
  type: string;
  requestId?: string;
  ok?: boolean;
  sessionId?: string;
  error?: string | null;
  id?: string;
  transition?: { from: string; to: string; event: string };
  failureReason?: string;
  records?: { kind: string; text?: string }[];
}

interface SeededAdapter {
  executablePath: string;
  launchRecordPath: string;
  nodeToolsSeenPath: string;
}

const claudeCodeArchive = PinnedArchive.parse((adapterArchivesJson as Record<string, unknown>)[CLAUDE_CODE_AGENT_ID]);

function commandPathOnTestPath(commandName: string): string {
  const searchFolders = (process.env.PATH ?? '').split(path.delimiter).filter((folder) => folder !== '');
  const foundPath = searchFolders.map((folder) => path.join(folder, commandName)).find((candidate) => fs.existsSync(candidate));
  if (foundPath === undefined) throw new Error(`${commandName} is not on the test's PATH, and the server needs it`);
  return foundPath;
}

function makeToolFolderWithoutNode(scenarioFolder: string): string {
  const toolFolder = path.join(scenarioFolder, 'tools');
  fs.mkdirSync(toolFolder);
  for (const toolName of SERVER_TOOL_NAMES) fs.symlinkSync(commandPathOnTestPath(toolName), path.join(toolFolder, toolName));
  return toolFolder;
}

function makeStudioRepo(scenarioFolder: string): string {
  const repoFolder = path.join(scenarioFolder, 'studio-repo');
  fs.mkdirSync(repoFolder);
  fs.writeFileSync(path.join(repoFolder, 'README.md'), '# studio repo\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoFolder });
  execFileSync('git', ['add', '.'], { cwd: repoFolder });
  execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: repoFolder });
  return repoFolder;
}

function seedReadyAdapterInstall(glimmervoidHome: string, scenarioFolder: string): SeededAdapter {
  const pinned = claudeCodeArchive.assetByHost[hostKey()];
  assert.ok(pinned, `${claudeCodeArchive.name} pins no build for ${hostKey()}`);
  const installFolder = path.join(glimmervoidHome, 'adapters', claudeCodeArchive.name, `${claudeCodeArchive.version}-${pinned.sha256.slice(0, PIN_HASH_LENGTH)}`);
  const executablePath = path.join(installFolder, claudeCodeArchive.executable);
  const launchRecordPath = path.join(scenarioFolder, 'adapter-launched-as');
  const nodeToolsSeenPath = path.join(scenarioFolder, 'node-tools-the-adapter-sees');
  const nodeToolLookups = NODE_TOOL_NAMES.map((toolName) => `command -v ${toolName} >> ${JSON.stringify(nodeToolsSeenPath)}`).join('; ');
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$0" > ${JSON.stringify(launchRecordPath)}`,
    `: > ${JSON.stringify(nodeToolsSeenPath)}; ${nodeToolLookups}`,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ACP_AGENT_PATH)} "$@"`,
    '',
  ].join('\n');
  fs.mkdirSync(installFolder, { recursive: true });
  fs.writeFileSync(executablePath, script, { mode: 0o755 });
  fs.writeFileSync(path.join(installFolder, READY_MARKER), '');
  return { executablePath, launchRecordPath, nodeToolsSeenPath };
}

test('a Studio session with the built-in Claude Code agent reaches its first turn through the fetched adapter on a PATH with no node, npm or npx', async (testContext) => {
  const scenarioFolder = fs.mkdtempSync(path.join(process.env.GLIMMERVOID_HOME ?? REPO_ROOT, 'studio-without-node-'));
  testContext.after(() => fs.rmSync(scenarioFolder, { recursive: true, force: true }));
  const toolFolder = makeToolFolderWithoutNode(scenarioFolder);
  const repoFolder = makeStudioRepo(scenarioFolder);
  const server = await startServer({
    scenarioName: 'studio-without-node',
    testContext,
    extraEnvironment: { PATH: toolFolder, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: UNREACHABLE_PROXY, HTTP_PROXY: UNREACHABLE_PROXY, NO_PROXY: '127.0.0.1,localhost' },
    seedConfig: { projects: [], autoResume: false, checkForUpdates: false, telemetry: { enabled: false }, capture: { enabled: false }, postTurnChecks: { enabled: false } },
  });
  testContext.after(() => fs.rmSync(server.home, { recursive: true, force: true }));

  const seeded = seedReadyAdapterInstall(server.home, scenarioFolder);
  const storeFinds = createPinnedArchiveStore(path.join(server.home, 'adapters')).readyExecutablePath(claudeCodeArchive);
  assert.equal(storeFinds, seeded.executablePath, 'the seeded install is not where the adapter store looks, so the folder naming changed and this seed must follow it');

  const client = await dashboardClient(server.port);
  const control = await openRecordingSocket<ControlFrame>(client, '/control');
  await waitForMessage(control.received, (frame) => frame.type === 'snapshot', 'the control snapshot');
  control.ws.send(JSON.stringify({ type: 'add-session', requestId: 'studio-without-node', name: 'studio', path: repoFolder, agent: CLAUDE_CODE_AGENT_ID, studio: true }));
  const added = await waitForMessage(control.received, (frame) => frame.type === 'add-session-result' && frame.requestId === 'studio-without-node', 'the Studio session reply', FIRST_TURN_DEADLINE_MS);
  assert.equal(added.ok, true, added.error ?? 'the Studio session was refused');

  const isSessionStatus = (frame: ControlFrame) => frame.type === 'session-status' && frame.id === added.sessionId;
  async function waitForSessionTransition(isWanted: (transition: NonNullable<ControlFrame['transition']>) => boolean, label: string): Promise<ControlFrame> {
    const isWantedOrFailed = (frame: ControlFrame) => isSessionStatus(frame) && frame.transition !== undefined && (frame.transition.to === 'FAILED' || isWanted(frame.transition));
    const settled = await waitForMessage(control.received, isWantedOrFailed, label, FIRST_TURN_DEADLINE_MS).catch((error: unknown) => {
      const sessionTransitions = control.received.filter(isSessionStatus).map((frame) => JSON.stringify(frame.transition));
      throw new Error(`${error instanceof Error ? error.message : String(error)}; transitions: ${sessionTransitions.join(', ')}\n${server.logText()}`);
    });
    assert.notEqual(settled.transition?.to, 'FAILED', `the Studio session failed: ${settled.failureReason ?? ''}\n${server.logText()}`);
    return settled;
  }

  await waitForSessionTransition((transition) => transition.to === 'IDLE', 'the Studio session to start and wait for a prompt');
  control.ws.send(JSON.stringify({ type: 'chat-send', requestId: 'first-prompt', id: added.sessionId, text: FIRST_PROMPT, attachments: [] }));
  const sent = await waitForMessage(control.received, (frame) => frame.type === 'chat-send-result' && frame.requestId === 'first-prompt', 'the first prompt reply');
  assert.equal(sent.ok, true, sent.error ?? 'the first prompt was refused');
  await waitForSessionTransition((transition) => transition.from === 'RUNNING' && BETWEEN_TURN_STATES.has(transition.to), 'the first turn to end');

  control.ws.send(JSON.stringify({ type: 'session-trace', requestId: 'first-turn-trace', id: added.sessionId, after: 0 }));
  const trace = await waitForMessage(control.received, (frame) => frame.type === 'session-trace-response' && frame.requestId === 'first-turn-trace', 'the session trace');
  const traceRecords = trace.records ?? [];
  assert.ok(traceRecords.some((record) => record.kind === 'prompt' && record.text?.includes(FIRST_PROMPT)), `the trace holds no first prompt: ${JSON.stringify(traceRecords)}`);
  assert.ok(traceRecords.some((record) => record.kind === 'assistant' && record.text === FAKE_AGENT_REPLY), `the trace holds no reply from the seeded adapter: ${JSON.stringify(traceRecords)}`);

  assert.equal(fs.readFileSync(seeded.launchRecordPath, 'utf8').trim(), seeded.executablePath, 'the agent did not start from the seeded install');
  assert.equal(fs.readFileSync(seeded.nodeToolsSeenPath, 'utf8'), '', 'node, npm or npx resolves on the PATH the server gave the agent');
  assert.deepEqual(NODE_TOOL_NAMES.filter((toolName) => fs.existsSync(path.join(toolFolder, toolName))), [], 'the server PATH folder holds a Node tool');

  await closeSocket(control.ws);
  const stopped = await server.stopProcessGroup('SIGTERM');
  testContext.diagnostic(`boot ${server.bootMs} ms, shutdown ${stopped.shutdownMs} ms`);
  assert.equal(stopped.exitCode, 0, server.logText());
});

export { SCENARIO_SEEDS };
