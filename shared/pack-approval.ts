import type { PackRow } from './contracts/control/pack-messages.ts';
import { ENGINE_ACT_GRANT_TEXT, SESSIONS_ACT_GRANT_TEXT } from './contracts/pack-bridge.ts';
import { REVIEW_ACTIONS_GRANT_TEXT } from './contracts/reviews.ts';
import { scheduleText } from './cron-text.ts';
import { isLoopbackHostname } from './loopback-hosts.ts';

const PACK_APPROVAL_HASH_PREFIX = '#pack/';
const PACK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function packApprovalUrl(port: number, packName: string): string {
  return `http://localhost:${port}/${PACK_APPROVAL_HASH_PREFIX}${packName}`;
}

export function packNameOfApprovalHash(hash: string): string | null {
  if (!hash.startsWith(PACK_APPROVAL_HASH_PREFIX)) return null;
  const packName = hash.slice(PACK_APPROVAL_HASH_PREFIX.length);
  return PACK_NAME_PATTERN.test(packName) ? packName : null;
}

function dashboardHashOfUrl(url: string, dashboardHost: string): string | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  const dashboard = URL.parse(`http://${dashboardHost}`);
  const isLoopbackOnDashboardPort = dashboard !== null && isLoopbackHostname(parsed.hostname) && parsed.port === dashboard.port;
  const isThisDashboard = parsed.host === dashboardHost || isLoopbackOnDashboardPort;
  if (!isThisDashboard || parsed.pathname !== '/') return null;
  return parsed.hash;
}

export function packNameOfApprovalUrl(url: string, dashboardHost: string): string | null {
  const hash = dashboardHashOfUrl(url, dashboardHost);
  return hash === null ? null : packNameOfApprovalHash(hash);
}

export function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

type PackGrantFold = { label: string; text: string };
type PackGrantItem = { text: string; detail: string | null; folds: PackGrantFold[] };
export type PackGrantSection = { title: string; items: PackGrantItem[] };

function grantItem(text: string, detail: string | null = null, folds: PackGrantFold[] = []): PackGrantItem {
  return { text, detail, folds };
}

function commandFold(command: readonly string[], label = 'Command'): PackGrantFold {
  return { label, text: command.join(' ') };
}

function hostOf(url: string): string {
  return URL.parse(url)?.host ?? url;
}

function namedCommands(row: PackRow): { commandRef: string; name: string }[] {
  const named = [
    ...row.jobs.map((job) => ({ commandRef: `job:${job.id}`, id: job.id, name: `Job ${job.label}` })),
  ];
  const countByName = new Map<string, number>();
  for (const command of named) countByName.set(command.name, (countByName.get(command.name) ?? 0) + 1);
  return named.map((command) => ({ commandRef: command.commandRef, name: (countByName.get(command.name) ?? 0) > 1 ? `${command.name} (${command.id})` : command.name }));
}

function commandName(row: PackRow, commandRef: string): string {
  return namedCommands(row).find((command) => command.commandRef === commandRef)?.name ?? `My PRs command ${commandRef.slice(commandRef.indexOf(':') + 1)}`;
}

function settingName(setting: PackRow['settings'][number]): string {
  return `${setting.label} (${setting.key})${setting.isOptional ? ', optional,' : ''}`;
}

function receiversText(row: PackRow, setting: PackRow['settings'][number]): string {
  if (setting.kind === 'text' && setting.commands.length === 0) return `passed to every command of the pack${row.workers.length === 0 ? '' : ' and filled into the prompts of its unattended agents'}`;
  if (setting.commands.length === 0) return 'passed to no command yet';
  return `passed to ${setting.commands.map((commandRef) => commandName(row, commandRef)).join(' and ')} only`;
}

function launcherStartText(launcher: PackRow['launchers'][number]): string {
  if (launcher.startsOnJob !== null) return `, when job ${launcher.startsOnJob} reports new events`;
  return launcher.schedule === null ? '' : `, ${scheduleText(launcher.schedule)}`;
}

export function launcherDetail(launcher: PackRow['launchers'][number]): string {
  const setup = [launcher.model, launcher.effort].filter((choice) => choice !== null).join(', ');
  return `starts ${launcher.agent}${setup === '' ? '' : ` (${setup})`} in ${launcher.project}${launcherStartText(launcher)}`;
}

function prFlowItems(row: PackRow): PackGrantItem[] {
  const { commands = [], rules = [] } = row.prFlows?.pack ?? {};
  const commandFolds = commands.map((command) => commandFold(command.command, `${command.label}${command.repos ? `, on ${command.repos.join(', ')}` : ''}`));
  return [
    ...(commands.length === 0 ? [] : [grantItem(plural(commands.length, 'My PRs command'), 'when you click them', commandFolds)]),
    ...(rules.length === 0 ? [] : [grantItem(plural(rules.length, 'My PRs rule'), 'act on your pull requests without a click', [{ label: 'Rules', text: rules.join('\n') }])]),
  ];
}

function jobStartText(row: PackRow, job: PackRow['jobs'][number]): string {
  const triggers: string[] = [];
  if (job.schedule !== null) triggers.push(scheduleText(job.schedule));
  if (row.engine !== null) triggers.push('when the engine starts it');
  if (job.wake !== null) triggers.push(`when a session watches it (every ${job.wake.intervalSeconds}s: ${job.wake.description})`);
  return triggers.length > 0 ? triggers.join(', and ') : 'when the engine starts it';
}

function engineStartsText(row: PackRow): string {
  const startedKinds = [...(row.jobs.length === 0 ? [] : ['jobs']), ...(row.workers.length === 0 ? [] : ['unattended agents'])];
  return startedKinds.length === 0 ? 'in the background whenever Glimmervoid runs' : `in the background whenever Glimmervoid runs, starting the ${startedKinds.join(' and ')} below by itself`;
}

export const WORKER_ACCESS_TEXT: { readonly [Access in PackRow['workers'][number]['access']]: string } = {
  closed: 'reads and writes only in a temporary folder of its own',
  research: 'searches the web and reads GitHub with your read token, and writes only in a temporary folder of its own',
};

function runsItems(row: PackRow): PackGrantItem[] {
  return [
    ...(row.engine === null ? [] : [grantItem('Engine', engineStartsText(row), [commandFold(row.engine.command)])]),
    ...row.workers.map((worker) => grantItem(`Unattended agent ${worker.label}`, `Claude Code${worker.model === null ? '' : ` (${worker.model})`}, when the engine starts it, with nobody watching; ${WORKER_ACCESS_TEXT[worker.access]}`, [{ label: 'Prompt', text: worker.prompt.text }])),
    ...row.jobs.map((job) => grantItem(commandName(row, `job:${job.id}`), jobStartText(row, job), [commandFold(job.command)])),
    ...row.launchers.map((launcher) => grantItem(`Launcher ${launcher.label}`, launcherDetail(launcher), [{ label: 'Prompt', text: launcher.prompt }])),
    ...row.agentClis.map((agentCli) => grantItem(`Agent ${agentCli.label}`, `a new agent in the add-session picker, started when you pick it`, [commandFold(agentCli.command)])),
    ...row.hooks.map((hook) => grantItem(`Hook ${hook.id}`, `before ${hook.tools.join(' and ')} tool calls in every session: ${hook.description}`, [commandFold(hook.command)])),
    ...prFlowItems(row),
  ];
}

function webItems(row: PackRow): PackGrantItem[] {
  return [
    ...row.workers.filter((worker) => worker.access === 'research').map((worker) => grantItem(`Unattended agent ${worker.label}`, `web search, GitHub${worker.fetchDomains.map((domain) => `, ${domain}`).join('')} and the hosts your settings allow every lane`)),
    ...(row.statusUrls.length === 0 ? [] : [grantItem(row.statusUrls.map(hostOf).join(', '), 'status pages read every five minutes')]),
    ...row.mcpServers.map((server) => grantItem(`MCP server ${server.name}`, `${hostOf(server.url)}, added to every session; with no secret the agent asks you to sign in`, [{ label: 'Address', text: server.url }])),
  ];
}

function sessionItems(row: PackRow): PackGrantItem[] {
  const skillNames = (row.agent?.skills ?? []).map((skill) => skill.name);
  return [
    ...(row.sessions?.dangerouslySkipPermissions ? [grantItem('Sessions without permission prompts', 'for the sessions it starts')] : []),
    ...(row.agent?.context ? [grantItem(`Context ${row.agent.context.path}`, 'read by every session', [{ label: 'What it says', text: row.agent.context.text }])] : []),
    ...(skillNames.length === 0 ? [] : [grantItem(`Skills ${skillNames.join(', ')}`, 'followed by every session', (row.agent?.skills ?? []).map((skill) => ({ label: skill.name, text: skill.text })))]),
  ];
}

export const ACT_GRANT_TEXT_BY_ACT: { readonly [Act in PackRow['panels'][number]['acts'][number]]: string } = {
  reviews: `acts as you in Reviews without asking: may ${REVIEW_ACTIONS_GRANT_TEXT}`,
  sessions: `may ${SESSIONS_ACT_GRANT_TEXT} without asking`,
  engine: `may ${ENGINE_ACT_GRANT_TEXT}`,
};

function panelDetail(panel: PackRow['panels'][number]): string | null {
  const parts = [...(panel.reads.length === 0 ? [] : [`reads ${panel.reads.join(', ')}`]), ...panel.acts.map((act) => ACT_GRANT_TEXT_BY_ACT[act])];
  return parts.length === 0 ? null : parts.join('; ');
}

function dashboardItems(row: PackRow): PackGrantItem[] {
  return [
    ...row.panels.map((panel) => grantItem(`Panel ${panel.label}`, panelDetail(panel))),
    ...(row.themes.length === 0 ? [] : [grantItem(plural(row.themes.length, 'theme'))]),
    ...(row.engine?.notifies ? [grantItem('Notifications', 'in the browser, and on Telegram when no dashboard is open')] : []),
  ];
}

export function packGrantSections(row: PackRow): PackGrantSection[] {
  const secretSettings = row.settings.filter((setting) => setting.kind === 'secret');
  const sections: PackGrantSection[] = [
    { title: 'Runs on this machine', items: runsItems(row) },
    { title: 'Gets from your vault', items: secretSettings.map((setting) => grantItem(settingName(setting), receiversText(row, setting))) },
    { title: 'Reaches the web', items: webItems(row) },
    { title: 'Changes every session', items: sessionItems(row) },
    { title: 'Adds to the dashboard', items: dashboardItems(row) },
    { title: 'Asks you for', items: row.settings.filter((setting) => setting.kind === 'text').map((setting) => grantItem(settingName(setting), receiversText(row, setting))) },
  ];
  return sections.filter((section) => section.items.length > 0);
}

function steeringWarnings(row: PackRow): string[] {
  if (!row.panels.some((panel) => panel.acts.includes('sessions'))) return [];
  const readsReviews = row.panels.some((panel) => panel.reads.includes('reviews'));
  const readsProviders = row.statusUrls.length > 0 && row.panels.some((panel) => panel.reads.includes('providers'));
  const outsideTexts = [...(readsReviews ? ['pull request text other people wrote'] : []), ...(readsProviders ? ['incident text the status pages write'] : []), ...(row.workers.length > 0 ? ['what its unattended agents wrote'] : [])];
  if (outsideTexts.length === 0) return [];
  return [`This pack reads ${outsideTexts.join(' and ')} and can start agents, and its panels share one store, so that text could steer what it runs.`];
}

function eventWarnings(row: PackRow): string[] {
  const hasEventLaunchers = row.launchers.some((launcher) => launcher.startsOnJob !== null);
  const hasWakeJobs = row.jobs.some((job) => job.wake !== null);
  if (!hasEventLaunchers && !hasWakeJobs) return [];
  if (hasEventLaunchers && hasWakeJobs) return ['This pack starts or wakes agents with text its jobs read, which may come from outside, so that text could steer what they do.'];
  if (hasWakeJobs) return ['This pack lets sessions subscribe to wake-source jobs whose output may come from outside and can wake or resume sleeping sessions, so that text could steer what they do.'];
  return ['This pack starts agents with text its jobs read, which may come from outside, so that text could steer what they do.'];
}

function permissionWarnings(sessions: PackRow['sessions']): string[] {
  if (!sessions?.dangerouslySkipPermissions) return [];
  if (sessions.saneYolo === undefined) return ['Sessions it starts skip permission prompts, with Sane YOLO as in your settings.'];
  return [`Sessions it starts skip permission prompts, with Sane YOLO ${sessions.saneYolo ? 'on' : 'off'}.`];
}

export function packWarnings(row: PackRow): string[] {
  return [...permissionWarnings(row.sessions), ...steeringWarnings(row), ...eventWarnings(row), ...row.mcpServers.flatMap((server) => server.notes)];
}

export function packGrantsSentence(row: PackRow): string {
  const sections = packGrantSections(row);
  if (sections.length === 0) return 'it adds nothing yet';
  return sections.map((section) => `${section.title}: ${section.items.map((item) => (item.detail === null ? item.text : `${item.text} (${item.detail})`)).join(', ')}`).join('. ');
}

type PackContents = {
  panels: readonly unknown[];
  launchers: readonly unknown[];
  themes: readonly unknown[];
  agent: { context: unknown; skills: readonly unknown[] } | null;
  mcpServers: readonly unknown[];
  hooks: readonly unknown[];
  agentClis: readonly unknown[];
  prFlows: unknown;
  engine: unknown;
  jobs: readonly unknown[];
  workers: readonly unknown[];
  settings: readonly unknown[];
};

export function packKindLabels(row: PackContents): string[] {
  const hasAgentFiles = row.agent !== null && (row.agent.context !== null || row.agent.skills.length > 0);
  return [
    ...(row.panels.length === 0 ? [] : ['Panel']),
    ...(row.launchers.length === 0 ? [] : ['Launcher']),
    ...(row.themes.length === 0 ? [] : [row.themes.length === 1 ? '1 theme' : `${row.themes.length} themes`]),
    ...(hasAgentFiles ? ['Agent skills'] : []),
    ...(row.mcpServers.length === 0 ? [] : ['MCP servers']),
    ...(row.hooks.length === 0 ? [] : ['Hooks']),
    ...(row.agentClis.length === 0 ? [] : ['Agents']),
    ...(row.prFlows ? ['PR commands'] : []),
    ...(row.engine ? ['Background engine'] : []),
    ...(row.workers.length === 0 ? [] : ['Unattended agents']),
    ...(row.jobs.length === 0 ? [] : ['Jobs']),
    ...(row.settings.length === 0 ? [] : ['Settings']),
  ];
}
