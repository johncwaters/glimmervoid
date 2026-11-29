import './helpers/isolate-home.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { glimmervoidHomeDir } from '../server/core/config-path-core.ts';
import { Config } from '../shared/contracts/config.ts';
import adapterArchivesJson from '../session/acp-adapter-archives.json' with { type: 'json' };
import {
  BUILT_IN_ACP_AGENTS,
  buildAcpAgentTable,
  describeAcpAgentResolvability,
  planAdapterLaunch,
  resolveAcpAgentLaunch,
} from '../session/drivers/acp-agents.ts';
import type { AcpAgentEntry, AcpAgentLaunchResult, AcpAgentResolvability, AcpAgentTableResult, AcpCommandProbeOptions } from '../session/drivers/acp-agents.ts';

test('ACP agent table resolves built-in and config rows to launch commands and fails closed on invalid or colliding rows', () => {
  assert.deepEqual(
    BUILT_IN_ACP_AGENTS.map((entry: AcpAgentEntry) => ({ id: entry.id, command: entry.command, args: entry.args })),
    [
      { id: 'claude-code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.112.0'] },
      { id: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.12.0'] },
      { id: 'antigravity', command: 'agy', args: ['acp'] },
    ],
  );

  const parsedConfig = Config.parse({
    projects: [],
    acpAgents: [
      { id: 'my-acp', label: 'My ACP', command: 'my-acp-bin', args: ['--stdio', '--model', 'Claude Opus', ''] },
    ],
  });

  const table: AcpAgentTableResult = buildAcpAgentTable(parsedConfig.acpAgents);
  assert.equal(table.ok, true);
  assert.deepEqual(table.entries.map((entry) => entry.id), ['claude-code', 'codex', 'antigravity', 'my-acp']);

  const claudeLaunch: AcpAgentLaunchResult = resolveAcpAgentLaunch('claude-code', parsedConfig.acpAgents);
  assert.equal(claudeLaunch.ok, true);
  assert.equal(claudeLaunch.file, 'npx');
  assert.deepEqual(claudeLaunch.args, ['-y', '@agentclientprotocol/claude-agent-acp@0.112.0']);

  const customLaunch = resolveAcpAgentLaunch('my-acp', parsedConfig.acpAgents);
  assert.equal(customLaunch.ok, true);
  assert.equal(customLaunch.file, 'my-acp-bin');
  assert.deepEqual(customLaunch.args, ['--stdio', '--model', 'Claude Opus', '']);

  const unknownLaunch = resolveAcpAgentLaunch('nonexistent', parsedConfig.acpAgents);
  assert.equal(unknownLaunch.ok, false);

  const probeOptions: AcpCommandProbeOptions = {
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    pathExists: (candidate) => candidate === '/usr/bin/npx',
  };
  const claudeProbe: AcpAgentResolvability = describeAcpAgentResolvability(table.entries[0], probeOptions);
  assert.equal(claudeProbe.resolvable, true);
  assert.equal(claudeProbe.doctorValue, 'npx -y @agentclientprotocol/claude-agent-acp@0.112.0: /usr/bin/npx, npx fetches the package on first use');

  const missingCustomProbe = describeAcpAgentResolvability(table.entries[3], probeOptions);
  assert.equal(missingCustomProbe.resolvable, false);
  assert.equal(missingCustomProbe.doctorValue, 'my-acp-bin --stdio --model "Claude Opus" "": not found on PATH');

  for (const invalidRows of [
    [{ id: 'claude-code', label: 'Shadow', command: 'claude-acp', args: [] }],
    [{ id: 'codex', label: 'Shadow', command: 'codex-acp', args: [] }],
    [{ id: 'antigravity', label: 'Shadow', command: 'agy', args: ['acp'] }],
    [
      { id: 'dup-acp', label: 'One', command: 'one-acp', args: [] },
      { id: 'dup-acp', label: 'Two', command: 'two-acp', args: [] },
    ],
    [{ id: 'bad-cmd', label: 'Shell', command: 'sh -c evil', args: [] }],
    [{ id: 'dot-cmd', label: 'Dot', command: '.', args: [] }],
    [{ id: 'dotdot-cmd', label: 'DotDot', command: '..', args: [] }],
    [{ id: 'nul-arg', label: 'Nul', command: 'good-bin', args: ['--flag', 'bad\0arg'] }],
    [{ id: 'extra-key', label: 'Extra', command: 'good-bin', args: [], shell: true }],
  ]) {
    assert.equal(Config.safeParse({ projects: [], acpAgents: invalidRows }).success, false);
    assert.equal(resolveAcpAgentLaunch('claude-code', invalidRows).ok, false);
  }
});

test('the Claude Code launch keeps npx when npx is on PATH and runs the fetched release when it is not', async (context) => {
  const archive = adapterArchivesJson['claude-code'];
  const pinned = (archive.assetByHost as Record<string, { sha256: string } | undefined>)[`${process.platform}-${process.arch}`];
  if (pinned === undefined) {
    context.skip(`no pinned build for ${process.platform}-${process.arch}`);
    return;
  }
  const claudeEntry = BUILT_IN_ACP_AGENTS[0];
  const declaredCommand = { file: claudeEntry.command, args: [...claudeEntry.args] };
  const isWindows = process.platform === 'win32';
  const npxFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-npx-'));
  const emptyFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-no-npx-'));
  const npxPath = path.join(npxFolder, isWindows ? 'npx.CMD' : 'npx');
  fs.writeFileSync(npxPath, '', { mode: 0o755 });

  assert.deepEqual(await planAdapterLaunch('claude-code', declaredCommand, { PATH: npxFolder, PATHEXT: '.CMD' }), { kind: 'declared', ...declaredCommand, resolvedPath: npxPath });
  assert.equal((await planAdapterLaunch('claude-code', declaredCommand, { PATH: emptyFolder }))?.kind, 'adapter-download');

  const installFolder = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'adapters', archive.name, `${archive.version}-${pinned.sha256.slice(0, 12)}`);
  const executablePath = path.join(installFolder, isWindows ? `${archive.executable}.exe` : archive.executable);
  fs.mkdirSync(installFolder, { recursive: true });
  fs.writeFileSync(executablePath, '', { mode: 0o755 });
  fs.writeFileSync(path.join(installFolder, '.glimmervoid-ready'), '');
  assert.deepEqual(await planAdapterLaunch('claude-code', declaredCommand, { PATH: emptyFolder }), { kind: 'adapter-binary', file: executablePath, args: [] });
  assert.equal(await planAdapterLaunch('codex', { file: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.12.0'] }, { PATH: emptyFolder }), null);
});
