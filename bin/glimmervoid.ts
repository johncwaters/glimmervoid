#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_API_VERBS, AGENT_URL_ENV } from '../shared/contracts/session.ts';
import type { AcpAgentDeclaration, CustomAgentDeclaration } from '../shared/contracts/config.ts';
import { execSync } from '../server/child-process-safe.ts';
import { agentCommandHelpLines } from '../server/core/agent-api-core.ts';
import { renderTable } from '../server/core/ascii-figure-core.ts';
import { decideConfigPath, glimmervoidHomeDir } from '../server/core/config-path-core.ts';
import { parseCommandLine } from '../server/core/command-line-core.ts';
import { OWNED_COMMAND_SPECS, isOwnedCommandName, parseCommand } from '../server/core/cli-spec-core.ts';
import type { OwnedCommandName, ParsedCommand } from '../server/core/cli-spec-core.ts';
import { nodePtyRebuildHint } from '../server/core/node-pty-preflight-core.ts';
import { firstLine } from '../server/core/text-core.ts';
import { errorText } from '../shared/text.ts';
import { probeNodePty } from '../server/node-pty-preflight.ts';
import { gitDoctorRows } from '../server/git/core/git-version-core.ts';
import { probeGitVersion } from '../server/git/git-version.ts';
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
  doctor              Check the install, PATH, agent CLIs and native module, then exit
  settings <cmd>      Read and change config.json: list, get, describe, set, unset, search, schema (each takes --json)
  packs <cmd>         Build a pack: guide, check <folder>, preview <folder>, list
  pr-flows check      Check PR flows sources, actions and rules; --pr <url> runs each approved source once
  pr-action report    Report a PR action run's outcome from the command it ran (--outcome, --message)
  github-usage        Show the GitHub calls and rate-limit points Glimmervoid spent in the last hour beside the account pool (--json)
  pair                Mint a single-use pairing link for a remote device
  pair --list         List paired devices
  pair --revoke <id>  Revoke a paired device
  agent setup grok    Install the Grok hook relay, which does nothing outside Glimmervoid
  doorman             Run the doorman, which forwards each tenant's traffic, wakes its server and hosts its watcher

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
  doctor: async () => {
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
  agent: async () => {
    const { runAgentSetupCli } = await import('../server/agent-setup-cli.ts');
    return runAgentSetupCli();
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
    return runDoormanCli({ tablePath: typeof values.tenants === 'string' ? values.tenants : null, stateUrl: typeof values.state === 'string' ? values.state : null, rawPort: typeof values.port === 'string' ? values.port : null });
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
  opencode: 'npm install -g @opencode/cli',
  pi: 'npm install -g @earendil-works/pi-coding-agent',
};

const OPENCODE_MINIMUM_MAJOR_VERSION = 2;

function openCodeVersionText(versionOutput: string): string {
  const majorVersion = Number.parseInt(/(\d+)\.\d+/.exec(versionOutput)?.[1] ?? '', 10);
  if (majorVersion >= OPENCODE_MINIMUM_MAJOR_VERSION) return versionOutput;
  return `${versionOutput || 'unknown'}; Glimmervoid needs OpenCode ${OPENCODE_MINIMUM_MAJOR_VERSION} or later: ${AGENT_INSTALL_COMMAND_BY_ID.opencode}`;
}

function missingAgentText(agentId: string): string {
  const installCommand = AGENT_INSTALL_COMMAND_BY_ID[agentId];
  if (!installCommand) return 'not found on PATH';
  return `not found on PATH; install with: ${installCommand}`;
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

async function readDeclaredDoctorAgents(): Promise<{
  customAgents: readonly CustomAgentDeclaration[];
  acpAgents: readonly AcpAgentDeclaration[];
  error: string | null;
}> {
  const decided = decideReadOnlyConfigPath();
  if (!decided.path) return { customAgents: [], acpAgents: [], error: null };
  const { loadConfigFile } = await import('../server/config-store.ts');
  try {
    const loaded = loadConfigFile(decided.path, { exitOnError: false });
    if (!loaded.config) return { customAgents: [], acpAgents: [], error: loaded.message };
    return {
      customAgents: loaded.config.customAgents ?? [],
      acpAgents: loaded.config.acpAgents ?? [],
      error: null,
    };
  } catch (err) {
    return { customAgents: [], acpAgents: [], error: `could not read ${decided.path}: ${firstLine(errorText(err))}` };
  }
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

  const declaredDoctorAgents = await readDeclaredDoctorAgents();
  try {
    const { listAgentIds, describeAgentResolvability, setCustomAgents } = await import('../session/adapters/index.ts');
    if (declaredDoctorAgents.error) line('config', declaredDoctorAgents.error);
    setCustomAgents(declaredDoctorAgents.customAgents);
    for (const id of listAgentIds()) {
      const { label, path: resolvedPath } = describeAgentResolvability(id);
      line(`${id} (${label})`, resolvedPath ?? missingAgentText(id));
    }
    const { inspectGrokAgentSetup } = await import('../server/agent-setup-cli.ts');
    const grokSetup = inspectGrokAgentSetup();
    line('grok hook setup', `${grokSetup.classification}: ${grokSetup.filePath}`);
    const { default: kimi } = await import('../session/adapters/kimi.ts');
    const { describeAgentHome } = await import('../session/agent-home.ts');
    const { KIMI_HOME_PROFILE } = await import('../session/core/agent-home-core.ts');
    line('kimi home', describeAgentHome(KIMI_HOME_PROFILE, kimi.expectedHooksBlock()));
    const { default: opencode } = await import('../session/adapters/opencode.ts');
    const openCodeCommand = opencode.resolveCommand();
    if (openCodeCommand.path) {
      const { execFileSync } = await import('../server/child-process-safe.ts');
      const versionCommand = opencode.buildSpawnCommand({ platform: process.platform, resolved: openCodeCommand, agentArgs: ['--version'] });
      line('opencode version', openCodeVersionText(execFileSync(versionCommand.file, versionCommand.args, { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim()));
    }
  } catch (err) {
    line('agents', `probe failed: ${firstLine(errorText(err))}`);
  }

  switchSection('ACP agents');
  try {
    const { buildAcpAgentTable, describeAcpAgentResolvability } = await import('../session/drivers/acp-agents.ts');
    if (declaredDoctorAgents.error) line('config', declaredDoctorAgents.error);
    const table = buildAcpAgentTable(declaredDoctorAgents.acpAgents);
    if (!table.ok) line('config', table.error);
    const entries = table.ok ? table.entries : [];
    for (const entry of entries) {
      const resolved = describeAcpAgentResolvability(entry);
      line(`${resolved.id} (${resolved.label})`, resolved.doctorValue);
    }
  } catch (err) {
    line('ACP agents', `probe failed: ${firstLine(errorText(err))}`);
  }

  switchSection('Relay');
  const { relayExecutablePath, relayExecutableProblem } = await import('../server/runtime-paths.ts');
  const relayPath = relayExecutablePath();
  line('glimmervoid-relay', relayPath === null ? 'not used: relays run through node' : relayExecutableProblem() ?? `ready: ${relayPath}`);

  switchSection('Sane YOLO');
  try {
    const { resolvePackageBin, scriptLaunch } = await import('../server/runtime-paths.ts');
    const { execFileSync } = await import('../server/child-process-safe.ts');
    const { inspectGrokAgentSetup } = await import('../server/agent-setup-cli.ts');
    const binPath = resolvePackageBin('cc-safety-net', 'cc-safety-net');
    line('Sane YOLO', binPath || 'not installed');
    const [saneYoloLauncher, ...saneYoloLaunchArguments] = binPath ? scriptLaunch(binPath, 'cc-safety-net', process.execPath) : [];
    if (saneYoloLauncher) line('cc-safety-net version', execFileSync(saneYoloLauncher, [...saneYoloLaunchArguments, '--version'], { encoding: 'utf8', timeout: 3000 }).trim());
    line('Codex hook trust', 'Sane YOLO is inactive unless Codex trusts the injected hooks.');
    line('Grok Sane YOLO', inspectGrokAgentSetup().saneYoloReady ? 'installed' : 'inactive; run glimmervoid agent setup grok');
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
  for (const [label, value] of gitDoctorRows(probeGitVersion())) line(label, value);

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
