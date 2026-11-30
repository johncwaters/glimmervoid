import './helpers/isolate-home.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { glimmervoidHomeDir } from '../server/core/config-path-core.ts';
import { Config } from '../shared/contracts/config.ts';
import adapterArchivesJson from '../session/acp-adapter-archives.json' with { type: 'json' };
import { planAcpLaunch } from '../session/core/acp-agents-core.ts';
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
});

test('the Codex launch keeps npx when npx is on PATH and otherwise runs the fetched adapter script with the codex it finds, or says why it cannot', async (context) => {
  if (process.platform === 'win32') {
    context.skip('the fake codex commands are POSIX shebang files with no PATHEXT name');
    return;
  }
  const archive = adapterArchivesJson.codex;
  const pinned = (archive.assetByHost as Record<string, { sha256: string } | undefined>)[`${process.platform}-${process.arch}`];
  assert.ok(pinned, `the codex archive pins no asset for ${process.platform}-${process.arch}`);
  const codexEntry = BUILT_IN_ACP_AGENTS[1];
  const declaredCommand = { file: codexEntry.command, args: [...codexEntry.args] };
  const commandLine = 'npx -y @agentclientprotocol/codex-acp@2.12.0';
  const npxFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-npx-'));
  const emptyFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-none-'));
  const nativeCodexFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-native-'));
  const scriptCodexFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-script-'));
  const nodeFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-node-'));
  fs.writeFileSync(path.join(npxFolder, 'npx'), '', { mode: 0o755 });
  const nativeCodexPath = path.join(nativeCodexFolder, 'codex');
  fs.writeFileSync(nativeCodexPath, '#!/bin/sh\nexec "/nix/store/0000-codex-0.200.0/bin/.codex-wrapped" "$@"\n', { mode: 0o755 });
  const scriptCodexPath = path.join(scriptCodexFolder, 'codex');
  fs.writeFileSync(scriptCodexPath, '#!/usr/bin/env node\nconsole.log(1);\n', { mode: 0o755 });
  fs.writeFileSync(path.join(nodeFolder, 'node'), '', { mode: 0o755 });
  const noCodexReason = 'no codex is on PATH for the fetched adapter to run';
  const nodeScriptReason = `${scriptCodexPath} is a Node script with no node on PATH to run it; install codex's native build`;

  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: [npxFolder, nativeCodexFolder].join(path.delimiter) }), { kind: 'declared', ...declaredCommand, resolvedPath: path.join(npxFolder, 'npx') });
  assert.equal(describeAcpAgentResolvability(codexEntry, { platform: 'linux', env: { PATH: npxFolder } }).doctorValue, `${commandLine}: ${path.join(npxFolder, 'npx')}, npx fetches the package on first use`);

  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: emptyFolder }), { kind: 'unresolved', ...declaredCommand, reason: noCodexReason });
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: nativeCodexFolder }), { kind: 'adapter-download', archive, env: { CODEX_PATH: nativeCodexPath } });
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: scriptCodexFolder }), { kind: 'unresolved', ...declaredCommand, reason: nodeScriptReason });
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: [scriptCodexFolder, nodeFolder].join(path.delimiter) }), { kind: 'adapter-download', archive, env: { CODEX_PATH: scriptCodexPath } });
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: scriptCodexFolder, CODEX_PATH: nativeCodexPath }), { kind: 'adapter-download', archive, env: { CODEX_PATH: nativeCodexPath } });

  const probeOf = (env: NodeJS.ProcessEnv) => describeAcpAgentResolvability(codexEntry, { platform: 'linux', env });
  assert.deepEqual([probeOf({ PATH: emptyFolder }).resolvable, probeOf({ PATH: emptyFolder }).doctorValue], [false, `${commandLine}: not found on PATH, and ${noCodexReason}`]);
  assert.deepEqual([probeOf({ PATH: scriptCodexFolder }).resolvable, probeOf({ PATH: scriptCodexFolder }).doctorValue], [false, `${commandLine}: not found on PATH, and ${nodeScriptReason}`]);
  assert.equal(probeOf({ PATH: nativeCodexFolder }).doctorValue, `${commandLine}: not found on PATH, Glimmervoid fetches the codex-acp 2.12.0 package on first use with codex at ${nativeCodexPath}`);
  const injectedProbe = describeAcpAgentResolvability(codexEntry, {
    platform: 'linux',
    env: { PATH: '/usr/bin:/opt/codex/bin' },
    pathExists: (candidate) => candidate === '/opt/codex/bin/codex',
    readCommandFile: (candidate) => ({ head: '', realPath: `${candidate}.mjs` }),
  });
  assert.deepEqual([injectedProbe.resolvable, injectedProbe.doctorValue], [false, `${commandLine}: not found on PATH, and /opt/codex/bin/codex is a Node script with no node on PATH to run it; install codex's native build`]);
  const npmCommandShimHead = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*', '',
  ].join('\r\n');
  const commandShimProbe = describeAcpAgentResolvability(codexEntry, {
    platform: 'linux',
    env: { PATH: '/usr/bin:/opt/npm' },
    pathExists: (candidate) => candidate === '/opt/npm/codex',
    readCommandFile: (candidate) => ({ head: npmCommandShimHead, realPath: `${candidate}.cmd` }),
  });
  assert.deepEqual([commandShimProbe.resolvable, commandShimProbe.doctorValue], [false, `${commandLine}: not found on PATH, and /opt/npm/codex is a Node script with no node on PATH to run it; install codex's native build`]);
  const shellShimCodexFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-shell-shim-'));
  const shellShimCodexPath = path.join(shellShimCodexFolder, 'codex');
  fs.writeFileSync(shellShimCodexPath, [
    '#!/bin/sh',
    'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
    'if [ -x "$basedir/node" ]; then',
    '  exec "$basedir/node"  "$basedir/../@openai/codex/bin/codex.js" "$@"',
    'else',
    '  exec node  "$basedir/../@openai/codex/bin/codex.js" "$@"',
    'fi',
    '',
  ].join('\n'), { mode: 0o755 });
  assert.deepEqual([probeOf({ PATH: shellShimCodexFolder }).resolvable, probeOf({ PATH: shellShimCodexFolder }).doctorValue], [false, `${commandLine}: not found on PATH, and ${shellShimCodexPath} is a Node script with no node on PATH to run it; install codex's native build`]);
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: shellShimCodexFolder }), { kind: 'unresolved', ...declaredCommand, reason: `${shellShimCodexPath} is a Node script with no node on PATH to run it; install codex's native build` });
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: [shellShimCodexFolder, nodeFolder].join(path.delimiter) }), { kind: 'adapter-download', archive, env: { CODEX_PATH: shellShimCodexPath } });

  const installFolder = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'adapters', archive.name, `${archive.version}-${pinned.sha256.slice(0, 12)}`);
  const scriptPath = path.join(installFolder, archive.executable);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, '');
  fs.writeFileSync(path.join(installFolder, '.glimmervoid-ready'), '');
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: nativeCodexFolder }), { kind: 'adapter-binary', file: scriptPath, args: [], env: { CODEX_PATH: nativeCodexPath } });
  assert.equal(probeOf({ PATH: nativeCodexFolder }).doctorValue, `${commandLine}: not found on PATH, runs the fetched adapter ${scriptPath} with codex at ${nativeCodexPath}`);
  assert.deepEqual(await planAdapterLaunch('codex', declaredCommand, { PATH: emptyFolder }), { kind: 'unresolved', ...declaredCommand, reason: noCodexReason });
});

test('a fetched adapter script that declares no host command plans like a fetched binary, with no codex anywhere', () => {
  const scriptArchiveWithNoHostCommand = { name: 'made-up-acp', version: '1.0.0', urlPrefix: 'https://registry.npmjs.org/@agentclientprotocol/made-up-acp/-/', executable: 'package/dist/index.js', assetByHost: {} };
  const declaredCommand = { file: 'npx', args: ['-y', '@agentclientprotocol/made-up-acp@1.0.0'] };
  assert.deepEqual(planAcpLaunch(declaredCommand, { resolvedCommandPath: null, adapterArchive: scriptArchiveWithNoHostCommand, readyAdapterPath: null, adapterHostCommand: null }), { kind: 'adapter-download', archive: scriptArchiveWithNoHostCommand });
});
