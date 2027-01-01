import { isRecord } from "../shared/coerce.ts";
import fs from 'node:fs';
import path from 'node:path';

import { FILE_ONLY_GROUPS, SETTINGS_REGISTRY } from '../shared/settings/registry.ts';
import type { SettingsEffect, SettingsRegistry, SettingsSection, SettingsSetting } from '../shared/settings/registry.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { LaneAccountLane } from '../shared/contracts/agent-accounts.ts';
import { Config } from '../shared/contracts/config.ts';
import {
  TELEMETRY_BASE_PROPERTY_KEYS, TELEMETRY_EVENT_SCHEMAS, TELEMETRY_EVENTS, TELEMETRY_KILL_SWITCH_FLAG, TELEMETRY_OPTIONAL_BASE_PROPERTY_KEYS,
} from '../shared/contracts/telemetry.ts';

interface EnvironmentVariable {
  name: string;
  audience: 'operator' | 'internal';
  description: string;
}

export const CONFIGURATION_DOC_PATH = path.join(import.meta.dirname, '..', 'docs', 'configuration.md');

export const ENVIRONMENT_VARIABLES: readonly EnvironmentVariable[] = Object.freeze([
  { name: 'GLIMMERVOID_HOME', audience: 'operator', description: 'Directory holding `config.json` and all machine state (pairings, recordings). Defaults to `~/.glimmervoid`.' },
  { name: 'GLIMMERVOID_CONFIG', audience: 'operator', description: 'Path to the config file, winning over `GLIMMERVOID_HOME`. The file must exist or the server exits with `Config file not found`. `--config <path>` sets it.' },
  { name: 'GLIMMERVOID_PORT', audience: 'operator', description: 'Local dashboard port, overriding `port` in `config.json`. `--port <number>` sets it.' },
  { name: 'GLIMMERVOID_PYROSCOPE_URL', audience: 'operator', description: 'A Pyroscope server URL, such as `http://127.0.0.1:4040`. When set, the server streams its CPU, wall and heap profiles there as service `glimmervoid`; unset, the profiler is never loaded. It needs a source checkout or a binary built with `node scripts/build.mjs --binary --profiling`; any other build logs one line and starts without it. Sessions never inherit it. `harness/profiling/setup-pyroscope.sh` sets up a local one.' },
  { name: 'GLIMMERVOID_HOST', audience: 'operator', description: 'Bind address for both listeners. Defaults to `127.0.0.1`; any non-loopback value is refused unless `GLIMMERVOID_INSECURE_BIND=1`.' },
  { name: 'GLIMMERVOID_INSECURE_BIND', audience: 'operator', description: 'Set to `1` to allow a non-loopback `GLIMMERVOID_HOST`. The local listener has no authentication, so this exposes full control of the machine to anyone who can reach the port.' },
  { name: 'GLIMMERVOID_HEADLESS', audience: 'operator', description: 'Set to `1` to serve no dashboard files, for a machine you only use through the Glimmervoid it is linked to. Linking, its sessions and the pages its agents show keep working; a browser gets one line of text. The remote setup session writes it into the service unit of a machine it sets up.' },
  { name: 'GLIMMERVOID_ALLOW_SHARED_HOME', audience: 'operator', description: 'Set to `1` to let a second Glimmervoid backend share a `GLIMMERVOID_HOME` already held by a live server (for example running a dev server beside an installed server). Spawned sessions, lanes, and pack commands never inherit it.' },
  { name: 'GLIMMERVOID_SUPERVISOR', audience: 'operator', description: 'Set to `launchd` in a launchd job that keeps Glimmervoid alive, so Restart exits with code 75 for launchd to start it again instead of starting its own replacement. A systemd unit needs nothing: its `INVOCATION_ID` does the same.' },
  { name: 'GLIMMERVOID_POSTHOG_API_KEY', audience: 'operator', description: 'Supplies `posthog.apiKey`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it.' },
  { name: 'GLIMMERVOID_TELEGRAM_BOT_TOKEN', audience: 'operator', description: 'Supplies `telegram.botToken`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it.' },
  { name: 'GLIMMERVOID_SLACK_WEBHOOK_URL', audience: 'operator', description: 'Supplies `slack.webhookUrl`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it.' },
  { name: 'GLIMMERVOID_POSTHOG_READ_API_KEY', audience: 'operator', description: 'Supplies `posthog.readApiKey`, the read-only PostHog key the watcher uses, overriding the stored value. It is stripped from every write, so a dashboard save never persists it.' },
  { name: 'GLIMMERVOID_GITHUB_READ_TOKEN', audience: 'operator', description: 'Supplies `github.readToken`, the read-only GitHub token lanes use for gh, overriding the stored value. It is stripped from every write, so a dashboard save never persists it.' },
  { name: 'GLIMMERVOID_WATCH_BRIDGE_TOKEN', audience: 'operator', description: 'Supplies `watchBridge.token` (minimum 16 characters) for the optional LAN watch listener, overriding the stored value. It is stripped from every write and settings export, and scrubbed from spawned session environments.' },
  { name: 'GLIMMERVOID_TELEMETRY', audience: 'operator', description: 'Set to `0` to turn off usage and error telemetry (error type, error code and scrubbed stack frames, never messages or paths) whatever `telemetry.enabled` says. `DO_NOT_TRACK=1` and `CI=true` turn it off too.' },
  { name: 'GLIMMERVOID_HANG_WATCHDOG', audience: 'operator', description: 'Set to `0` to turn off the server event-loop hang watchdog worker. Defaults to on outside test runs and active debugger sessions.' },
  { name: 'GLIMMERVOID_TELEMETRY_PROJECT_TOKEN', audience: 'internal', description: 'Sends telemetry to another PostHog project instead of the Glimmervoid one, so end-to-end checks of a development build stay out of real usage data. Not an operator setting.' },
  { name: 'GLIMMERVOID_DEBUG_SPAWN', audience: 'operator', description: 'Any non-empty value logs which executable each agent command resolved to at spawn.' },
  { name: 'GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS', audience: 'internal', description: "Set by the test harness once it strips agents from PATH; a server that sees it keeps that PATH instead of adding the login shell PATH and the usual install folders at boot, so a test server never reaches the operator's real agents. Not an operator setting." },
  { name: 'GLIMMERVOID_GITHUB_API_BASE', audience: 'internal', description: 'Points GitHub probes at a fake GitHub API for the end-to-end runs. Honored only on a loopback address; any other value is ignored with one warning. Not an operator setting.' },
  { name: 'GLIMMERVOID_POSTHOG_INGEST_HOST', audience: 'internal', description: 'Sends telemetry to a fake PostHog ingest for the end-to-end runs. Honored only on a loopback address; any other value is ignored with one warning. Not an operator setting.' },
  { name: 'GLIMMERVOID_SANE_YOLO_PATH', audience: 'internal', description: 'Names the Sane YOLO binary only in supervised sessions, so an installed hook stays inert outside Glimmervoid. Not an operator setting.' },
  { name: 'GLIMMERVOID_PACK_HOOK_FILES', audience: 'internal', description: 'Set by Glimmervoid in each session environment when an approved pack carries hooks; lists the hook files the hook tool relay runs before a tool call. Not an operator setting.' },
  { name: 'GLIMMERVOID_HOOK_URL', audience: 'internal', description: 'Set by Glimmervoid in each session environment as the hook relay target. Not an operator setting.' },
  { name: 'GLIMMERVOID_AGENT_URL', audience: 'internal', description: 'Set by Glimmervoid in each session environment; `glimmervoid push`, `spawn`, `attention` and `sessions` read it. Not an operator setting.' },
  { name: 'GLIMMERVOID_MCP_TOKEN', audience: 'internal', description: 'Set by Glimmervoid in each supervised session environment as the bearer credential for the local Glimmervoid MCP endpoint. Not an operator setting.' },
  { name: 'GLIMMERVOID_PR_ACTION_REPORT_URL', audience: 'internal', description: 'Set by Glimmervoid in the environment of each `prFlows.prActions` run; `glimmervoid pr-action report` posts the run outcome there. Not an operator setting.' },
  { name: 'GLIMMERVOID_PR_ACTION_TOKEN', audience: 'internal', description: 'The per-run token `glimmervoid pr-action report` sends with a report; it stops working once the run has a final outcome. Not an operator setting.' },
  { name: 'GLIMMERVOID_SIGN_URL', audience: 'internal', description: 'Set by Glimmervoid in each operator session environment; `glimmervoid ssh-sign`, which git runs to sign a commit, posts there so the server signs with the operator\'s forwarded ssh agent. Not an operator setting.' },
  { name: 'GLIMMERVOID_GIT_CREDENTIAL_URL', audience: 'internal', description: 'Set by Glimmervoid in each operator session environment when no git credential helper already covers github.com; `glimmervoid git-credential`, which git runs as that helper, posts there so the server answers with the connected GitHub user token. Not an operator setting.' },
  { name: 'GLIMMERVOID_HANDOFF_FROM_PID', audience: 'internal', description: 'Set by Glimmervoid on a replacement server during an unsupervised restart handoff so it waits briefly for that predecessor PID to release the home lock. Not an operator setting.' },
]);

export const UNLISTED_KEY_NOTES: Readonly<Record<string, string>> = Object.freeze({
  projects: 'Projects shown in the dashboard, added from the Add Session dialog. Each entry has `path` (required), optional `name`, `repos` (two or more member repositories for a workspace session), `baseBranch` (the branch sessions of this project start from and merge back into, set by a Radar fix session), `agent` (an agent id: `claude-code`, `codex`, `antigravity`, `shell`, or an agent a pack adds), `accountId` (the `agentAccounts` entry the session runs under; unset, the machine\'s own login) and `codexBypassHookTrust` (file-only, default off).',
  agentAccounts: 'Added agent accounts, each with `id`, `agent`, `label` and `folder` (the signed-in agent home that account runs from). A Claude Code account folder keeps its own login, `.claude.json` and org policy files, and links everything else to the real `~/.claude`; its `mcpServers` are copied from the real `.claude.json` at each spawn.',
  agentAccountDefaults: 'The account Add session preselects for a new session of each agent, keyed by agent id, for example `{ "claude-code": "claude-a1b2c3" }`. Unset, or naming an account that no longer exists, a new session runs on the machine\'s own login. Set it with Make default in Settings > Accounts. A session from Quick session keeps its source session\'s account; sessions opened from an issue or a pull request run on the machine\'s own login.',
  agentLocalAccountLabels: 'Custom display names for each agent\'s built-in local login, keyed by agent id, for example `{ "claude-code": "Personal" }`. Unset, that row shows `Local login`. Set it with Rename in Settings > Accounts.',
  laneAccounts: `The Claude Code account each lane runs under, keyed by lane (${LaneAccountLane.options.map((lane) => `\`${lane}\``).join(', ')}): an \`agentAccounts\` id, or \`null\` for the machine's own login. A lane left out runs under the Claude Code entry of \`agentAccountDefaults\`. Lanes running another agent always use the machine's own login. Set it in Settings > Accounts.`,
  machines: 'Machines this one is linked to, added with `glimmervoid machine add`, or by the other machine when it links this one and gets linked back. Each entry has `id`, `name`, `url` (its remote address), and the power fields, all `null` until you set them: `wakeCommand` and `sleepCommand` (a program and its arguments as a list, never run through a shell), `wakeDeadlineSeconds` (required with a `wakeCommand`) and `idleSleepMinutes` (needs a `sleepCommand`). Both commands run on this machine, for example `"wakeCommand": ["ssh", "pi", "wakeonlan", "aa:bb:cc:dd:ee:ff"]` and `"sleepCommand": ["ssh", "desk", "sudo", "systemctl", "suspend"]`; their output is not kept and their arguments are never logged or shown. Work sent to a machine that is not connected runs its `wakeCommand` once and waits up to `wakeDeadlineSeconds`, at most 240, for it to link. A machine with no working or waiting session, no session a parent started that is still open, and no open view for `idleSleepMinutes` gets its `sleepCommand`, which may take up to 60 seconds, and is woken in time for the next scheduled wake of a session there; without a `wakeCommand` it stays on while such a wake is set. When a sleep fails or the machine stays on, its line under Machines says why and Glimmervoid tries again after the next idle time. A hand edit applies without a restart, and deleting an entry while Glimmervoid runs also deletes its stored pairing.',
  remote: 'Remote listener, always on and answering paired devices only: `port` (a free port the system picks when unset, published in `~/.glimmervoid/remote-listener/<local port>.port`; must differ from the local port), `publicHost`, `allowedOrigins` and `ownerLogin` (when set, only that Tailscale login is answered; trustworthy only when the remote port is reached solely through HTTP-mode `tailscale serve`, since any other proxy, or `tailscale serve --tcp` or `--tls-terminated-tcp`, lets a client send its own `Tailscale-User-Login`), `trustTailscaleLogin` (needs `ownerLogin`; when true, a page opened by that login is paired automatically, but only while `tailscale serve status` shows an HTTP-mode handler proxying to the remote port, no TCP forward to it, and the listener bound to loopback, checked again before each pairing; needs the `tailscale` command on PATH; a revoked device still signed in to that login pairs again, so remove it from the tailnet instead). The server starts its own doorman, which hosts its watcher, on this machine and keeps it in `~/.glimmervoid/doorman/<port>/`. Needs a server restart. See [Remote access](../README.md#remote-access).',
  hooks: 'Operator-defined hooks per project, managed from the dashboard Hooks panel.',
  guardrails: 'Retired and ignored: a leftover block logs one line at startup. `guardrails.unreadablePaths` moved to `saneYoloUnreadablePaths`. `sessionSandbox` sandboxes sessions instead.',
  verification: 'File-only. Checks each session runs in its worktree at turn end, keyed by repository path: `{ "repos": { "<repo path>": { "checks": [{ "id": "test", "command": "npm test" }], "timeoutSeconds": 300, "gate": { "enabled": true, "required": ["test"] } } } }`. A command is a plain program and arguments, never run through a shell; one with shell syntax is skipped. The Changes panel shows each check with its output tail. With `gate.enabled`, `glimmervoid push` and a session finish refuse to merge while the worktree has uncommitted changes, and until every required check (all checks when `required` is unset) passed on the current commit, running them first when that commit or the checks changed since the last passing run; an invalid entry refuses every merge in that repository. Checks run with a minimal environment, and do not run at all while `sessionSandbox` is on, because they would run agent-edited code outside the sandbox.',
  sessionSandbox: 'File-only, default off, Linux and macOS. On, every session started from a project starts inside an OS sandbox (`@anthropic-ai/sandbox-runtime` on Linux, a generated Seatbelt profile under `/usr/bin/sandbox-exec` on macOS) that keeps the Glimmervoid home, the vault and the box\'s credentials out of the agent\'s reach and limits network access to the model, GitHub and package registry hosts, while the agent keeps its own repos and logins. Lane sessions (Radar, pack workers, task titles) still run outside it. On macOS the session reaches only the agent endpoint port on loopback, never the dashboard, and cannot listen on a TCP port. The server refuses to start with it on any other platform, and on Linux a session start is refused when `socat` is not on `PATH`.',
  watchBridge: 'File-only, default off. Dedicated opt-in LAN HTTP listener for ESP32 watch status polling (`GET /watch/status`) and voice replies (`POST /watch/voice`), authenticated by `X-Watch-Token`: `enabled` (default `false`), `port` (default `8765`, must differ from local and remote ports), `bindHost` (default `0.0.0.0`), and `token` (minimum 16 characters, or set `GLIMMERVOID_WATCH_BRIDGE_TOKEN`). Never serves dashboard, control, or terminal routes. Needs a server restart.',
});

const BROWSER_LEVEL = 'browser';

const EFFECT_NOTES: Readonly<Record<SettingsEffect, string>> = Object.freeze({
  now: '',
  'new-sessions': 'Applies to new sessions.',
  restart: 'Needs a server restart.',
});

function notesCell(parts: readonly string[]): string {
  return escapeCell(parts.filter(Boolean).join(' '));
}

function escapeCell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

const DOCUMENTED_DEFAULTS: Readonly<Record<string, unknown>> = Object.freeze({ ...DEFAULT_CONFIG });

function defaultAtPath(dottedPath: string): unknown {
  let cursor: unknown = DOCUMENTED_DEFAULTS;
  for (const segment of dottedPath.split('.')) {
    if (!isRecord(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function formatDefault(value: unknown): string {
  if (value === undefined) return '';
  return `\`${escapeCell(JSON.stringify(value))}\``;
}

function resolvedDefault(setting: SettingsSetting): unknown {
  const serverDefault = defaultAtPath(setting.path);
  if (serverDefault !== undefined) return serverDefault;
  return setting.defaultValue;
}

function rootKeyOf(settingPath: string): string {
  return settingPath.split('.')[0];
}

function isConfigKeyRow(setting: SettingsSetting): boolean {
  return !setting.path.startsWith('status:') && !setting.path.startsWith('pref:');
}

function configRowsOf(section: SettingsSection): SettingsSetting[] {
  return section.settings.filter(isConfigKeyRow);
}

function fileOnlyRowsOf(registry: SettingsRegistry, groupId: string): SettingsSetting[] {
  return registry.fileOnly.filter((setting) => setting.group === groupId);
}

function settingRow(setting: SettingsSetting): string {
  const fileOnlyNote = setting.access === 'file-only' ? `**File-only.** ${setting.fileOnlyReason ?? ''}` : '';
  const notes = notesCell([setting.description, EFFECT_NOTES[setting.takesEffect], fileOnlyNote]);
  return `| \`${setting.path}\` | ${escapeCell(setting.title)} | ${formatDefault(resolvedDefault(setting))} | ${notes} |`;
}

function settingsTable(title: string, description: string, rows: readonly SettingsSetting[], preamble: readonly string[] = []): string[] {
  if (rows.length === 0) return [];
  return [
    `### ${title}`, '', description, '',
    ...preamble,
    '| Key | Setting | Default | Notes |', '|-----|---------|---------|-------|',
    ...rows.map(settingRow), '',
  ];
}

function sectionMarkdown(registry: SettingsRegistry, section: SettingsSection): string[] {
  const rows = [...configRowsOf(section), ...fileOnlyRowsOf(registry, section.id)];
  const preamble = section.id === 'lanes-posthog'
    ? ['The PostHog lane only starts when `posthog.host`, `posthog.apiKey`, `telegram.botToken` and `telegram.chatId` are all set: its alerts go to Telegram, so configure the Telegram section first.', '']
    : [];
  return settingsTable(section.title, section.description, rows, preamble);
}

function fileOnlyGroupsMarkdown(registry: SettingsRegistry): string[] {
  return Object.entries(FILE_ONLY_GROUPS).flatMap(([groupId, group]) => settingsTable(group.title, group.description, fileOnlyRowsOf(registry, groupId)));
}

function browserPreferencesMarkdown(sections: readonly SettingsSection[]): string[] {
  const rows = sections.flatMap((section) => section.settings).filter((setting) => setting.scope === BROWSER_LEVEL);
  return [
    '## Browser preferences',
    '',
    'Stored in each browser, not in `config.json`, so every device keeps its own. Change them in Settings.',
    '',
    '| Setting | Default | Notes |',
    '|---------|---------|-------|',
    ...rows.map((setting) => `| ${escapeCell(setting.title)} | ${formatDefault(setting.defaultValue)} | ${notesCell([setting.description, EFFECT_NOTES[setting.takesEffect]])} |`),
    '',
  ];
}

export function unlistedConfigKeys(registry: SettingsRegistry = SETTINGS_REGISTRY): string[] {
  const listedRoots = new Set([
    ...registry.sections.flatMap((section) => configRowsOf(section).map((setting) => rootKeyOf(setting.path))),
    ...registry.fileOnly.map((setting) => rootKeyOf(setting.path)),
  ]);
  return Object.keys(Config.shape).filter((key) => !listedRoots.has(key));
}

function unlistedKeysMarkdown(registry: SettingsRegistry): string[] {
  const rows = unlistedConfigKeys(registry).map((key) => `| \`${key}\` | ${formatDefault(defaultAtPath(key))} | ${escapeCell(UNLISTED_KEY_NOTES[key] ?? '')} |`);
  return [
    '## Keys outside the Settings view',
    '',
    'Edit these in `config.json` unless the note names another dashboard surface.',
    '',
    '| Key | Default | Notes |',
    '|-----|---------|-------|',
    ...rows,
    '',
  ];
}

function telemetryMarkdown(): string[] {
  const rows = TELEMETRY_EVENTS.map((event) => {
    const propertyKeys = Object.keys(TELEMETRY_EVENT_SCHEMAS[event.name].shape).map((key) => `\`${key}\``).join(', ');
    return `| \`${event.name}\` | ${escapeCell(propertyKeys || 'none')} | ${escapeCell(event.description)} |`;
  });
  const baseKeys = TELEMETRY_BASE_PROPERTY_KEYS.map((key) => `\`${key}\``).join(', ');
  const optionalBaseKeys = TELEMETRY_OPTIONAL_BASE_PROPERTY_KEYS.map((key) => `\`${key}\``).join(', ');
  return [
    '## Telemetry',
    '',
    'Glimmervoid sends usage and error events to its own PostHog project, under a random install id kept in `telemetry.json` in the Glimmervoid home (`~/.glimmervoid`, or `$GLIMMERVOID_HOME`). That id gets a PostHog person profile, which `app_started` and `app_active` fill with the first version, platform and install flavor seen. It never sends a hash of an account id or anything read from the login of another tool: GitHub is reported only as how it is reached. Profiles are never merged, so Delete my data erases only this install. It never sends an email, a name, a token, a path on your machine, a repository, branch, session, prompt, notice text, error message from Glimmervoid or an agent, or terminal output, and stack frames are cut to the package or URL path. The data is used only to improve Glimmervoid: never sold, never used for marketing or sales. A crash is kept in `telemetry-pending-crash.json` beside it until the next start sends it, or deletes it unsent when telemetry is off. It prints a notice once on first start. Turn it off with `telemetry.enabled`, `GLIMMERVOID_TELEMETRY=0`, `DO_NOT_TRACK=1` or `CI=true`.',
    '',
    `At start and once a day it also asks PostHog for the \`${TELEMETRY_KILL_SWITCH_FLAG}\` flag for its install id. It also checks when telemetry is turned back on. Once that flag comes back disabled it sends nothing, across restarts too, until a later check returns it enabled; a failed check or a missing flag changes nothing. The maintainers stop all sending by setting the flag's rollout to 0%; deactivating or deleting the flag does not stop installs, because PostHog then leaves it out of the answer. That request is skipped whenever telemetry is off.`,
    '',
    `Every event also carries ${baseKeys}, where \`is_dev_install\` is true for a git clone, a source checkout or a Glimmervoid home other than \`~/.glimmervoid\`, plus ${optionalBaseKeys} on a published build linked to its PostHog release.`,
    '',
    '| Event | Properties | When |',
    '|-------|------------|------|',
    ...rows,
    '',
  ];
}

function environmentMarkdown(): string[] {
  const rows = ENVIRONMENT_VARIABLES.map((variable) => `| \`${variable.name}\` | ${variable.audience} | ${escapeCell(variable.description)} |`);
  return [
    '## Environment variables',
    '',
    'Rows marked internal are set by Glimmervoid itself for its child processes; they are listed so nothing it reads is undocumented.',
    '',
    '| Variable | Audience | Effect |',
    '|----------|----------|--------|',
    ...rows,
    '',
  ];
}

export function renderConfigurationDoc(): string {
  const registry = SETTINGS_REGISTRY;
  const configSections = registry.sections.filter((section) => section.level !== BROWSER_LEVEL);
  const lines = [
    '# Configuration reference',
    '',
    'Every setting, config key and environment variable Glimmervoid reads. Generated from the code by `npm run docs:config`, so do not edit it by hand.',
    '',
    '## Where the config lives',
    '',
    'Glimmervoid uses `~/.glimmervoid/config.json`, creating it with defaults on first run. `GLIMMERVOID_HOME` moves that directory, and `GLIMMERVOID_CONFIG` (or `--config <path>`) points at another file, which must exist.',
    '',
    '## Changing a setting',
    '',
    'Use the dashboard Settings view, `glimmervoid settings set <key> <value>`, or edit `config.json` directly; the server reloads it on save. Rows marked **File-only** are not in the Settings view, though its search still finds them and shows their key.',
    '',
    'Settings in `config.json` apply to this machine. A change to a setting in the tables below takes effect at once unless its row says it applies to new sessions or needs a server restart.',
    '',
    'A block key such as `posthog` accepts more nested keys than listed here; `shared/contracts/config.ts` is the full schema.',
    '',
    '## Settings',
    '',
    ...configSections.flatMap((section) => sectionMarkdown(registry, section)),
    ...fileOnlyGroupsMarkdown(registry),
    ...unlistedKeysMarkdown(registry),
    ...environmentMarkdown(),
    ...telemetryMarkdown(),
    ...browserPreferencesMarkdown(registry.sections),
  ];
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

if (process.argv[1] === import.meta.filename) {
  fs.writeFileSync(CONFIGURATION_DOC_PATH, renderConfigurationDoc(), 'utf8');
  console.log(`Wrote ${path.relative(process.cwd(), CONFIGURATION_DOC_PATH)}`);
}
