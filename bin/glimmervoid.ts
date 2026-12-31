#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_API_VERBS, AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { execFileSync, execSync } from '../server/child-process-safe.ts';
import { agentCommandHelpLines } from '../server/core/agent-api-core.ts';
import { renderTable } from '../server/core/ascii-figure-core.ts';
import { decideConfigPath, glimmervoidHomeDir } from '../server/core/config-path-core.ts';
import { parseCommandLine } from '../server/core/command-line-core.ts';
import { OWNED_COMMAND_SPECS, isOwnedCommandName, parseCommand } from '../server/core/cli-spec-core.ts';
import type { OwnedCommandName, ParsedCommand } from '../server/core/cli-spec-core.ts';
import { nodePtyRebuildHint } from '../server/core/node-pty-preflight-core.ts';
import { withoutPairingTokens } from '../server/core/pairing-token.ts';
import { firstLine } from '../server/core/text-core.ts';
import { errorText } from '../shared/text.ts';
import { probeNodePty } from '../server/node-pty-preflight.ts';
import { packageRoot } from '../server/runtime-paths.ts';
import { findGlimmervoidCommands, formatDuplicateInstallWarning, formatPathNotice, npmGlobalBinDir, onPath, pnpmGlobalBinDir } from './path-doctor.ts';

const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string };

const USAGE = `Usage: glimmervoid [command] [options]

With no command, starts the server.

Commands:
  open [link]         Open the dashboard in the browser, starting Glimmervoid in the background first when it is not running; with a glimmervoid:// link, only start it
  start <prompt>      Start a supervised session on a prompt, starting Glimmervoid in the background first when it is not running (--project, --name, --agent)
  shortcut            Put a Glimmervoid icon on the desktop that runs glimmervoid open; running it again replaces the icon
  doctor              Check the install, or use --remote to check a running Linux host behind Tailscale
  settings <cmd>      Read and change config.json: list, get, describe, set, unset, search, schema (each takes --json)
  packs <cmd>         Build a pack: guide, check <folder>, preview <folder>, list
  pr-flows check      Check PR flows sources, actions and rules; --pr <url> runs each approved source once
  pr-action report    Report a PR action run's outcome from the command it ran (--outcome, --message)
  github-usage        Show the GitHub calls and rate-limit points Glimmervoid spent in the last hour beside the account pool (--json)
  pair                Mint a single-use pairing link for a remote device
  pair --list         List paired devices
  pair --revoke <id>  Revoke a paired device
  machine <cmd>       Link other machines and follow their sessions: add <name> <address> <pairing link>, dial <name> <home-url> [pairing link] [--ephemeral], list, remove <name>
  doorman             Run the doorman, which hosts this server's watcher; the server starts it by itself
  terminal-keeper     Run the terminal keeper, which holds agent terminals while the server restarts; the server starts it by itself

Inside a Glimmervoid session:
${agentCommandHelpLines().join('\n')}
  ssh-sign            Sign a commit with the operator's forwarded ssh agent (git runs this)
  git-credential      Give git the GitHub token of the connected GitHub user (git runs this)

Options:
  --port <number>     Server port (default: 3000)
  --config <path>     Config file (default: ~/.glimmervoid/config.json)
  --name <label>      Name for the device being paired (with pair)
  --no-open           Do not open the dashboard in a browser on first start
  --version           Print the version
  --help, -h          Print this help`;

const commandLine = parseCommandLine(args);

function hidePairingTokensIn(stream: NodeJS.WriteStream): void {
  const writeToStream = stream.write.bind(stream) as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;
  stream.write = (chunk: string | Uint8Array, ...rest: unknown[]) => writeToStream(typeof chunk === 'string' ? withoutPairingTokens(chunk) : Buffer.from(withoutPairingTokens(Buffer.from(chunk).toString('latin1')), 'latin1'), ...rest);
}

const isMintingPairingLink = commandLine.kind === 'subcommand' && commandLine.name === 'pair';
if (commandLine.kind !== 'server') hidePairingTokensIn(process.stderr);
if (commandLine.kind !== 'server' && !isMintingPairingLink) hidePairingTokensIn(process.stdout);

if (commandLine.kind === 'help') {
  console.log(USAGE);
  await printSessionLimits();
  await drainOutput();
  process.exit(0);
}

if (commandLine.kind === 'refused') {
  console.error(commandLine.text);
  await drainOutput();
  process.exit(1);
}

if (commandLine.kind === 'version') {
  console.log(pkg.version);
  process.exit(0);
}

if (commandLine.globalOptions.configPath) {
  process.env.GLIMMERVOID_CONFIG = commandLine.globalOptions.configPath;
}

if (commandLine.globalOptions.port) {
  process.env.GLIMMERVOID_PORT = commandLine.globalOptions.port;
}

type SubcommandRunner = (subcommandArgs: string[], subcommandName: string) => Promise<number>;
type ParsedRun = Extract<ParsedCommand, { kind: 'run' }>;
type OwnedCommandRunner = (parsed: ParsedRun) => Promise<number>;

const OWNED_COMMAND_RUNNERS: Record<OwnedCommandName, OwnedCommandRunner> = {
  open: async ({ positionals }) => {
    const { runOpenCli } = await import('../server/open-cli.ts');
    return runOpenCli({ link: positionals[0] ?? null });
  },
  start: async ({ values, positionals }) => {
    const { runStartCli } = await import('../server/start-cli.ts');
    return runStartCli({
      project: typeof values.project === 'string' ? values.project : undefined,
      name: typeof values.name === 'string' ? values.name : undefined,
      agent: typeof values.agent === 'string' ? values.agent : undefined,
      prompt: positionals.join(' '),
    });
  },
  shortcut: async () => {
    const { runShortcutCli } = await import('../server/desktop-shortcut.ts');
    return runShortcutCli();
  },
  doctor: async ({ values }) => {
    if (values.remote === true) {
      const { runRemoteDoctor } = await import('../server/pair-cli.ts');
      return runRemoteDoctor(decideReadOnlyConfigPath().path);
    }
    const isEveryNativeModuleLoading = await runDoctor();
    return isEveryNativeModuleLoading ? 0 : 1;
  },
  pair: async ({ values }) => {
    const { runPairCli } = await import('../server/pair-cli.ts');
    return runPairCli({
      isListing: values.list === true,
      revokeDeviceId: typeof values.revoke === 'string' ? values.revoke : null,
      deviceName: typeof values.name === 'string' ? values.name : null,
    });
  },
  machine: async (parsed) => {
    const { runMachineCli } = await import('../server/machines/machine-cli.ts');
    return runMachineCli(parsed);
  },
  settings: async (parsed) => {
    const { runParsedSettingsCli } = await import('../server/settings-cli.ts');
    return runParsedSettingsCli(parsed);
  },
  'pr-flows': async (parsed) => {
    const { runPrFlowsCheckCli } = await import('../server/pr-flows-cli.ts');
    return runPrFlowsCheckCli(parsed);
  },
  packs: async (parsed) => {
    const { runPacksCli } = await import('../server/packs/packs-cli.ts');
    return runPacksCli(parsed);
  },
  'github-usage': async ({ values }) => {
    const { runGithubUsageCli } = await import('../server/github-usage-cli.ts');
    return runGithubUsageCli({ isJson: values.json === true });
  },
  'pr-action': async (parsed) => {
    const { runPrActionReportCli } = await import('../server/pr-flows-cli.ts');
    return runPrActionReportCli(parsed);
  },
  doorman: async ({ values }) => {
    const { runDoormanCli } = await import('../cloud/doorman/doorman.ts');
    return runDoormanCli({ tablePath: typeof values.tenants === 'string' ? values.tenants : null, rawPort: typeof values.port === 'string' ? values.port : null });
  },
  'terminal-keeper': async ({ values }) => {
    const { runTerminalKeeperCli } = await import('../session/terminal-keeper/keeper.ts');
    return runTerminalKeeperCli({ stateDir: typeof values.state === 'string' ? values.state : null });
  },
  'ssh-sign': async ({ rawArgs }) => {
    const { runSshSignCli } = await import('../server/ssh-sign-cli.ts');
    return runSshSignCli(rawArgs);
  },
  'git-credential': async ({ rawArgs }) => {
    const { runGitCredentialCli } = await import('../server/git-credential-cli.ts');
    return runGitCredentialCli(rawArgs);
  },
  'gh-post': async ({ rawArgs }) => {
    const { runGhPostCli } = await import('../server/gh-post-cli.ts');
    return runGhPostCli(rawArgs);
  },
};

function applyTrailingGlobalOptions({ values }: ParsedRun): void {
  if (typeof values.config === 'string') process.env.GLIMMERVOID_CONFIG = values.config;
  if (typeof values.port === 'string') process.env.GLIMMERVOID_PORT = values.port;
}

async function runOwnedCommand(name: OwnedCommandName, subcommandArgs: string[]): Promise<number> {
  const parsed = parseCommand(OWNED_COMMAND_SPECS[name], subcommandArgs);
  if (parsed.kind === 'help') {
    console.log(parsed.text);
    return 0;
  }
  if (parsed.kind === 'refused') {
    console.error(parsed.text);
    return 1;
  }
  applyTrailingGlobalOptions(parsed);
  return OWNED_COMMAND_RUNNERS[name](parsed);
}

const SUBCOMMAND_RUNNERS = new Map<string, SubcommandRunner>([
  ...Object.keys(OWNED_COMMAND_SPECS).filter(isOwnedCommandName).map((name): [string, SubcommandRunner] => [name, (subcommandArgs) => runOwnedCommand(name, subcommandArgs)]),
  ...AGENT_API_VERBS.filter((verb) => !isOwnedCommandName(verb)).map((verb): [string, SubcommandRunner] => [verb, async (subcommandArgs, subcommandName) => {
    const { runAgentApiCli } = await import('../server/agent-api-cli.ts');
    return runAgentApiCli([subcommandName, ...subcommandArgs]);
  }]),
]);

const AGENT_INSTALL_COMMAND_BY_ID: Readonly<Record<string, string>> = {
  'claude-code': 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  pi: 'npm install -g @earendil-works/pi-coding-agent, then run pi and type /login to sign in to OpenRouter',
};

function missingAgentText(agentId: string): string {
  const installCommand = AGENT_INSTALL_COMMAND_BY_ID[agentId];
  if (!installCommand) return 'not found on PATH';
  return `not found on PATH; install with: ${installCommand}`;
}

async function agentRows(): Promise<string[][]> {
  try {
    const { listAgentIds, describeAgentResolvability, getAdapter } = await import('../session/adapters/index.ts');
    return listAgentIds().flatMap((id) => {
      const { label, path: resolvedPath } = describeAgentResolvability(id);
      const foundRow = [`${id} (${label})`, resolvedPath ?? missingAgentText(id)];
      const installProblem = resolvedPath === null ? null : getAdapter(id)?.installProblem?.() ?? null;
      return installProblem === null ? [foundRow] : [foundRow, [`${id} problem`, installProblem]];
    });
  } catch (error) {
    return [['agents', `probe failed: ${firstLine(errorText(error))}`]];
  }
}

async function printSessionLimits(): Promise<void> {
  if (!process.env[AGENT_URL_ENV]) return;
  const { sessionLimitsHelpLines } = await import('../server/agent-api-cli.ts');
  const limitsLines = await sessionLimitsHelpLines();
  console.log(`\n${limitsLines.join('\n')}`);
}

function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.once('error', () => resolve());
    stream.write('', () => resolve());
  });
}

async function drainOutput(): Promise<void> {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}

async function exitAfterOutputDrains(exitCode: number): Promise<never> {
  await drainOutput();
  process.exit(exitCode);
}

async function runSubcommandToExitCode(runSubcommand: SubcommandRunner, subcommandArgs: string[], subcommandName: string): Promise<number> {
  try {
    return await runSubcommand(subcommandArgs, subcommandName);
  } catch (err) {
    console.error(errorText(err));
    return 1;
  }
}

async function dispatchCommandLine(): Promise<void> {
  if (commandLine.kind !== 'subcommand') {
    await import('../server/index.ts');
    return;
  }
  const runSubcommand = SUBCOMMAND_RUNNERS.get(commandLine.name);
  if (!runSubcommand) {
    console.error(`Unknown command: ${commandLine.name}\n${USAGE}`);
    await exitAfterOutputDrains(1);
    return;
  }
  await exitAfterOutputDrains(await runSubcommandToExitCode(runSubcommand, commandLine.subcommandArgs, commandLine.name));
}

await dispatchCommandLine();

function decideReadOnlyConfigPath(): ReturnType<typeof decideConfigPath> {
  return decideConfigPath({
    env: process.env,
    homeDir: glimmervoidHomeDir(os.homedir(), process.env),
  }, (candidate) => fs.existsSync(candidate));
}

function resolveConfigPathReadOnly(): string {
  const decided = decideReadOnlyConfigPath();
  if (decided.path) return decided.path;
  if (decided.source === 'env') return `${decided.envPath} (set via GLIMMERVOID_CONFIG, but NOT found)`;
  return `${decided.homePath} (created on first run)`;
}

async function runDoctor(): Promise<boolean> {
  const platform = process.platform;
  const homedir = os.homedir();
  const pathEnv = process.env.PATH || process.env.Path || '';
  let section = 'Versions';
  let rows: string[][] = [];
  const line = (label: string, value: string) => rows.push([label, value]);
  const flush = () => {
    console.log(renderTable({ title: section, rows, terminalColumns: process.stdout.columns }));
    rows = [];
  };
  const switchSection = (nextSection: string) => {
    flush();
    console.log('');
    section = nextSection;
  };

  console.log('glimmervoid doctor\n');

  line('glimmervoid', pkg.version);
  line('node', process.version);
  line('platform', `${platform} ${process.arch}`);

  switchSection('This CLI');
  line('running from', process.argv[1] || '(unknown)');
  line('package dir', packageRoot);
  const { detectInstallFlavor } = await import('../server/update-check.ts');
  const installFlavor = detectInstallFlavor(packageRoot).flavor;

  switchSection('PATH registration');

  const isGlobalPackageInstall = installFlavor === 'npm-global';
  const resolveNpmBin = () => npmGlobalBinDir({ env: process.env, platform, homedir }) || npmGlobalBinDir({ env: process.env, platform, homedir, resolvedPrefix: resolveNpmGlobalPrefix(execSync) });
  const npmBin = isGlobalPackageInstall ? resolveNpmBin() : null;
  const npmOn = npmBin ? onPath(npmBin, { pathEnv, platform }) : false;
  if (isGlobalPackageInstall) {
    line('npm global bin', npmBin || '(unknown)');
    line('on PATH', npmBin ? (npmOn ? 'yes' : 'NO') : 'unknown');
  }
  const pnpmBin = isGlobalPackageInstall ? pnpmGlobalBinDir({ env: process.env, platform, homedir }) : null;
  if (pnpmBin && fs.existsSync(pnpmBin)) {
    line('pnpm global bin', pnpmBin);
    line('on PATH', onPath(pnpmBin, { pathEnv, platform }) ? 'yes' : 'NO');
  }
  const glimmervoidCommands = findGlimmervoidCommands({ pathEnv, platform, resolveCommand: resolveInstalledCommand });
  for (const command of glimmervoidCommands) {
    const target = command.installPath === command.commandPath ? '' : ` -> ${command.installPath}`;
    line('glimmervoid on PATH', `${command.commandPath}${target}`);
  }
  if (glimmervoidCommands.length === 0) line('glimmervoid on PATH', 'not found');

  switchSection('Package managers');
  try {
    const { resolveInstallPath } = await import('../server/install-path.ts');
    const { tools } = await resolveInstallPath(['npm', 'pnpm']);
    const INSTALL_PATH_SOURCE_TEXT = { server: 'on PATH', 'login-shell': 'from your login shell PATH', 'known-dir': 'in a usual install folder' } as const;
    for (const tool of tools) line(tool.name, tool.path ? `${tool.path} (${INSTALL_PATH_SOURCE_TEXT[tool.source ?? 'server']})` : 'not found; new worktrees start without its dependencies');
  } catch (err) {
    line('package managers', `probe failed: ${firstLine(errorText(err))}`);
  }

  switchSection('Agents');

  rows.push(...(await agentRows()));

  switchSection('Relay');
  const { relayExecutablePath, relayExecutableProblem } = await import('../server/runtime-paths.ts');
  const relayPath = relayExecutablePath();
  line('glimmervoid-relay', relayPath === null ? 'not used: relays run through node' : relayExecutableProblem() ?? `ready: ${relayPath}`);

  switchSection('Sane YOLO');
  try {
    const { resolvePackageBin, scriptLaunch } = await import('../server/runtime-paths.ts');
    const binPath = resolvePackageBin('cc-safety-net', 'cc-safety-net');
    line('Sane YOLO', binPath || 'not installed');
    const [saneYoloLauncher, ...saneYoloLaunchArguments] = binPath ? scriptLaunch(binPath, 'cc-safety-net', process.execPath) : [];
    if (saneYoloLauncher) line('cc-safety-net version', execFileSync(saneYoloLauncher, [...saneYoloLaunchArguments, '--version'], { encoding: 'utf8', timeout: 3000 }).trim());
    line('Codex hook trust', 'Sane YOLO is inactive unless Codex trusts the injected hooks.');
  } catch (err) {
    line('Sane YOLO', `probe failed: ${firstLine(errorText(err))}`);
  }

  switchSection('Native module');
  const nodePty = await probeNodePty();
  if (nodePty.ok) line('node-pty', 'loads OK');
  if (!nodePty.ok) {
    line('node-pty', 'FAILED to load');
    line('reason', nodePty.reason);
    line('hint', nodePtyRebuildHint({ platform, flavor: installFlavor, installPath: packageRoot }));
  }
  const { isEveryProbeLoading, probeNativeModules } = await import('../server/native-probes.ts');
  const nativeProbeRows = await probeNativeModules();
  for (const [label, outcome] of nativeProbeRows) line(label, outcome);

  switchSection('Git');
  line('git', readGitVersion());

  switchSection('Config');
  line('resolved config', resolveConfigPathReadOnly());
  flush();

  if (npmBin && !npmOn) {
    console.log(`\n${formatPathNotice({ installedBinDir: npmBin, onPathFlag: false, platform })}`);
  }
  const duplicateInstallWarning = formatDuplicateInstallWarning(glimmervoidCommands);
  if (duplicateInstallWarning) console.log(`\n${duplicateInstallWarning}`);
  return nodePty.ok && isEveryProbeLoading(nativeProbeRows);
}

function readGitVersion(): string {
  try {
    const versionOutput = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
    const match = /^git version (\d+\.\d+(?:\.\d+)?)/.exec(versionOutput);
    return match ? match[1] : 'unknown';
  } catch {
    return 'unknown';
  }
}

function resolveInstalledCommand(commandPath: string): string | null {
  try {
    if (!fs.statSync(commandPath).isFile()) return null;
    return fs.realpathSync(commandPath);
  } catch {
    return null;
  }
}

function resolveNpmGlobalPrefix(exec: typeof execSync): string | null {
  try {
    const out = exec('npm prefix -g', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const prefix = String(out || '').trim();
    if (prefix) return prefix;
  } catch {
    return null;
  }
  return null;
}
