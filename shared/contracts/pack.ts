import { Cron } from 'croner';
import { z } from 'zod';
import { ThemePalette } from './theme-palette.ts';
import { AgentCliDeclarations } from './agent-cli.ts';
import type { AgentCliDeclaration } from './agent-cli.ts';
import { LaunchAgent, LaunchEffort, LaunchModel, LaunchPrompt, LauncherLabel, LauncherProject, PackLauncherLastRun } from './pack-launch.ts';
import { PACK_ID_PATTERN, PackBridgeTopic, PackName, PackPanelAct, PackSettingValue, PackSourceSlug, SESSIONS_ACT_GRANT_TEXT, ENGINE_ACT_GRANT_TEXT } from './pack-bridge.ts';
import { REVIEW_ACTIONS_GRANT_TEXT } from './reviews.ts';
import { SKILL_NAME_PATTERN } from '../skill-frontmatter-core.ts';
import { isLoopbackHostname } from '../loopback-hosts.ts';
import { SecretName, isPackVaultName } from './secrets.ts';
import { PackPrFlowRule, PrFlowItemAction, PrFlowPackRequires, PrFlowPrAction, PrFlowSourceCommand, RepoScope, prFlowRulesJsonSchema } from './pr-flows.ts';

const PACK_SCHEMA_URL = 'https://glimmervoid.dev/schema/pack.v1.json';
export const PACK_FILE_NAME = 'pack.json';
export const WORKER_RESULT_FILENAME = 'result.json';

const PackFilePath = z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,200}$/, { error: 'a pack file path is relative, inside the pack, and uses letters, digits, dot, dash, underscore and slash' });

const RETIRED_COMMUNITY_SECTION_TEXT = 'the community section is gone with the built-in Community tab; update the pack, or show questions in a panel of its own fed by an engine, as the posthog-community example does';

export const PackHeader = z.strictObject({
  $schema: z.string().optional().describe(`Set it to ${PACK_SCHEMA_URL} so an editor completes and checks the file; Glimmervoid ignores it`),
  name: PackName.describe('Unique among installed packs; a second pack with the same name is refused. Theme and panel ids are scoped to it, so they never clash with another pack'),
  version: z.number().int().positive().describe('Your release number, shown to the operator beside the pack; raise it with each change. Approval follows the files, not this number: any changed file asks again'),
  description: z.string().max(500).optional().describe('One or two sentences shown on the pack card in the Packs tab and in the packs guide'),
  preview: PackFilePath.refine((filePath) => /\.(png|webp)$/.test(filePath), { error: 'a pack preview is a .png or .webp file' }).optional().describe('An image of what the pack adds, shown on its card in the Packs tab before it is approved. Glimmervoid releases after 0.58.4 read it; older ones refuse a manifest that sets it'),
  requires: PrFlowPackRequires.default({ env: [], programs: [] }).describe('What this machine needs for the pack; while anything is missing the pack stays off here and its card says what, without counting as a problem in the pack'),
  prFlows: z.unknown().optional(),
  ui: z.unknown().optional(),
  launchers: z.unknown().optional(),
  sessions: z.unknown().optional(),
  status: z.unknown().optional(),
  agent: z.unknown().optional(),
  agentClis: z.unknown().optional(),
  mcp: z.unknown().optional(),
  hooks: z.unknown().optional(),
  settings: z.unknown().optional(),
  jobs: z.unknown().optional(),
  engine: z.unknown().optional(),
  workers: z.unknown().optional(),
}, { error: (issue) => (issue.code === 'unrecognized_keys' && issue.keys.includes('community') ? RETIRED_COMMUNITY_SECTION_TEXT : undefined) });
export type PackHeader = z.infer<typeof PackHeader>;

export const PackPrFlows = z.strictObject({
  repos: RepoScope.describe('The default owner/name repositories, matched case-insensitively, for every prAction, source and rule of this pack that lists no repos of its own; an entry\'s own repos narrow this default to the repositories both list; every repository when absent'),
  prActions: z.array(PrFlowPrAction).default([]).describe('Buttons on a pull request; the command prints {"outcome":"done|started|refused|failed","message":"..."}, and one that prints started reports later with glimmervoid pr-action report'),
  sources: z.array(PrFlowSourceCommand).default([]).describe('Commands run on each pull request that print {"findings":[{"path","lineStart","lineEnd","priority","body","url"}],"status":[{"label","state"}]}, at most 200 findings and 4 status lines'),
  actions: z.array(PrFlowItemAction).default([]).describe('Commands rules run on one review item with run:<id>; they print {"outcome":"done|started|refused|failed","message":"..."} and are limited to repositories only through the rules that name them'),
  rules: z.array(PackPrFlowRule).default([]).describe('Run after your own config.json rules; the first rule that matches an item decides it'),
}).superRefine((section, context) => {
  for (const kind of ['prActions', 'sources', 'actions'] as const) {
    const seenIds = new Set<string>();
    section[kind].forEach((command, index) => {
      if (seenIds.has(command.id)) context.addIssue({ code: 'custom', path: [kind, index, 'id'], message: `the id '${command.id}' is already used in ${kind}` });
      seenIds.add(command.id);
    });
  }
});
export type PackPrFlows = z.infer<typeof PackPrFlows>;

const PackItemId = z.string().regex(new RegExp(`^${PACK_ID_PATTERN}$`), { error: 'an id is lowercase letters, digits and dashes, at most 40 characters' }).describe('Unique within its list in this pack, and scoped to the pack name so it never clashes with another pack');


export const PackPanel = z.strictObject({
  id: PackItemId,
  label: z.string().trim().min(1).max(24).describe('The tab name of the panel in the dashboard'),
  entry: PackFilePath.refine((filePath) => filePath.endsWith('.html'), { error: 'a panel entry is an .html file' }).describe('The HTML page the panel opens, relative to the pack folder'),
  icon: PackFilePath.refine((filePath) => filePath.endsWith('.svg'), { error: 'a panel icon is an .svg file' }).optional().describe('An .svg file in the pack shown beside the panel label'),
  reads: z.array(PackBridgeTopic).default([]).describe('The bridge topics this panel may receive; the operator sees them before approving, and a subscribe for any other topic is ignored'),
  acts: z.array(PackPanelAct).default([]).describe(`What this panel may do as the operator, without asking again: reviews lets it ${REVIEW_ACTIONS_GRANT_TEXT}; sessions lets it ${SESSIONS_ACT_GRANT_TEXT}, using the pack sessions settings; engine lets it ${ENGINE_ACT_GRANT_TEXT}; the operator sees it before approving`),
});

export const PackUi = z.strictObject({
  themes: z.array(ThemePalette.extend({ id: PackItemId })).max(8).default([]).describe('Color themes added to the Theme picker'),
  panels: z.array(PackPanel).max(8).default([]).describe('HTML pages shown as dashboard tabs, each sandboxed with no network and talking to the dashboard only through the panel bridge'),
}).superRefine((section, context) => {
  for (const kind of ['themes', 'panels'] as const) {
    const seenIds = new Set<string>();
    section[kind].forEach((item, index) => {
      if (seenIds.has(item.id)) context.addIssue({ code: 'custom', path: [kind, index, 'id'], message: `the id '${item.id}' is already used in ${kind}` });
      seenIds.add(item.id);
    });
  }
});
export type PackUi = z.infer<typeof PackUi>;

const CRON_FIELD_COUNT = 5;

function isFiveFieldCron(pattern: string): boolean {
  if (pattern.split(/\s+/).length !== CRON_FIELD_COUNT) return false;
  try {
    new Cron(pattern);
    return true;
  } catch {
    return false;
  }
}

export const PackLauncher = z.strictObject({
  id: PackItemId,
  label: LauncherLabel.describe('The button text, also the name of the session it starts'),
  project: LauncherProject.describe('owner/name: the first configured project whose origin is that GitHub repository; or an absolute path of a folder on this machine. A launcher whose project matches nothing shows disabled, or as a warning on the Packs tab when it has a schedule'),
  agent: LaunchAgent, model: LaunchModel, effort: LaunchEffort, prompt: LaunchPrompt,
  schedule: z.string().trim().max(100).refine(isFiveFieldCron, { error: 'a launcher schedule is a cron pattern of five fields such as "0 9 * * 1-5"' }).optional()
    .describe('A cron pattern of five fields in the operator timezone; the launcher starts its session on this schedule and has no button in the Add session picker, closing its last session first when that has finished, skipping a run while that session still works, waits or holds unmerged work, and catching up runs missed while Glimmervoid was down only with catchUp'),
  catchUp: z.boolean().optional().describe('With a schedule, start one run at once when a scheduled run fell while Glimmervoid was down or the host slept; off skips missed runs'),
  startsOnJob: PackItemId.optional().describe('The id of a job of this pack that has a schedule, in place of a schedule of its own: the launcher starts one session when that job prints events it has not seen, and puts them after the prompt as untrusted text. The job prints {"events":[{"id","title","url","text"}]}, at most 200, where url and text may be left out and an id, at most 200 characters, never changes; a longer title than 300 characters or text than 4000 is cut. The first run, and the first after a pack file or a text setting of the job changes, only records what is there. A session gets at most 20 events and the rest wait for the next run, as they do while the last session still works, waits or holds unmerged work. Glimmervoid releases after 0.73.4 read it; older ones refuse a launcher that sets it'),
});
export type PackLauncher = z.infer<typeof PackLauncher>;

export function isAutomaticLauncher(launcher: PackLauncher): boolean {
  return launcher.schedule !== undefined || launcher.startsOnJob !== undefined;
}

export { EVENTS_PER_SESSION_MAX, LauncherEvent, LauncherEvents, SEEN_EVENT_IDS_MAX } from './pack-events.ts';
export type { LauncherEvent as LauncherEventType } from './pack-events.ts';

export const PackLaunchers = z.array(PackLauncher).max(16).superRefine((launchers, context) => {
  const seenIds = new Set<string>();
  launchers.forEach((launcher, index) => {
    if (seenIds.has(launcher.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `the id '${launcher.id}' is already used in launchers` });
    seenIds.add(launcher.id);
    if (launcher.startsOnJob !== undefined && (launcher.schedule !== undefined || launcher.catchUp !== undefined)) context.addIssue({ code: 'custom', path: [index, 'startsOnJob'], message: 'a launcher that starts on a job has no schedule or catchUp of its own; set them on the job' });
  });
});

export const PackSessions = z.strictObject({
  dangerouslySkipPermissions: z.boolean().default(false).describe('Sessions this pack starts skip the agent\'s permission prompts; the operator sees it before approving'),
  saneYolo: z.boolean().optional().describe('With dangerouslySkipPermissions, also catch risky commands with Sane YOLO; absent follows the operator\'s default'),
});
export type PackSessions = z.infer<typeof PackSessions>;

const PACK_STATUS_URLS_MAX = 8;

export const PackStatus = z.strictObject({
  urls: z.array(z.url({ protocol: /^https$/, error: 'a status URL is an https URL' }).max(2048)).max(PACK_STATUS_URLS_MAX).superRefine((urls, context) => {
    if (new Set(urls).size !== urls.length) context.addIssue({ code: 'custom', message: 'a status URL is listed twice' });
  }).describe('Statuspage summary URLs, such as https://www.githubstatus.com/api/v2/summary.json; the providers topic carries their open incidents'),
});
export type PackStatus = z.infer<typeof PackStatus>;

const PACK_AGENT_SKILLS_MAX = 32;

export function packSkillNameOf(skillFolder: string): string {
  return skillFolder.split('/').at(-1) ?? '';
}

const PackSkillFolder = PackFilePath.refine((skillFolder) => SKILL_NAME_PATTERN.test(packSkillNameOf(skillFolder)), { error: 'a skill folder name is lowercase letters, digits and dashes, at most 64 characters' });

export const PackAgent = z.strictObject({
  context: PackFilePath.optional().describe('A file in the pack that every session\'s first prompt names, so the agent reads it when the task touches what it covers; the operator reads it word for word before approving'),
  skills: z.array(PackSkillFolder).max(PACK_AGENT_SKILLS_MAX).default([]).describe('Skill folders in the pack, each holding a SKILL.md; every session gets them, as /<pack>:<folder name> on Claude Code and <pack>-<folder name> on Codex'),
}).superRefine((section, context) => {
  const seenNames = new Set<string>();
  section.skills.forEach((skillFolder, index) => {
    const skillName = packSkillNameOf(skillFolder);
    if (seenNames.has(skillName)) context.addIssue({ code: 'custom', path: ['skills', index], message: `the skill name '${skillName}' is already used in skills` });
    seenNames.add(skillName);
  });
});
export type PackAgent = z.infer<typeof PackAgent>;

const SeenLauncherEvents = z.strictObject({ sourceDigest: z.string(), eventIds: z.array(z.string()) });
export type SeenLauncherEvents = z.infer<typeof SeenLauncherEvents>;

export const PackLauncherRuns = z.strictObject({
  sessionIdByRun: z.record(z.string().min(1), z.string().min(1)).default({}),
  lastFiredAtByRun: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  seenEventsByRun: z.record(z.string().min(1), SeenLauncherEvents).default({}),
  lastRunByRun: z.record(z.string().min(1), PackLauncherLastRun).default({}),
});
export type PackLauncherRuns = z.infer<typeof PackLauncherRuns>;

export const GLIMMERVOID_MCP_SERVER_NAME = 'glimmervoid';

function isHttpsOrLoopbackHttp(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed === null) return false;
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
}

const PACK_MCP_URL_PATTERN = '^(https://|http://(127\\.0\\.0\\.1|localhost|\\[::1\\])([:/?#]|$))[^${}]*$';

export const PackMcpServer = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, { error: 'a server name is lowercase letters, digits, dash and underscore, at most 40 characters' })
    .refine((name) => name !== GLIMMERVOID_MCP_SERVER_NAME, { error: `the server name '${GLIMMERVOID_MCP_SERVER_NAME}' is glimmervoid's own` })
    .meta({ not: { const: GLIMMERVOID_MCP_SERVER_NAME }, description: 'The name every agent lists the server under; a server the operator registered under the same name gives way to this one in glimmervoid sessions' }),
  url: z.url().refine(isHttpsOrLoopbackHttp, { error: 'a server url is https, or http on 127.0.0.1, ::1 or localhost' })
    .refine((url) => !/[${}]/.test(url), { error: 'a server url holds no $, { or }, since agents expand ${VAR} and {env:VAR} in it' })
    .meta({ pattern: PACK_MCP_URL_PATTERN, description: 'The streamable HTTP MCP endpoint; with no secret the agent signs in through its own MCP OAuth login' }),
  secret: SecretName.refine((name) => !isPackVaultName(name), { error: 'a GLIMMERVOID_PACK_ secret belongs to pack settings' }).optional()
    .describe('A bearer token sent to this server: glimmervoid reads the name from the vault at session start once the operator allows it for the project, and passes it by environment variable, never argv; while it is denied or cannot be read, a session leaves the server out'),
});
export type PackMcpServer = z.infer<typeof PackMcpServer>;
export type PackMcpLaunch = { servers: PackMcpServer[]; env: Record<string, string> };
export type PackMcpLaunchHold = PackMcpLaunch | { held: Promise<PackMcpLaunch> };

export const PackMcp = z.strictObject({
  servers: z.array(PackMcpServer).min(1).max(8).describe('MCP servers every locally launched glimmervoid session gets once the operator approves the pack'),
}).superRefine((section, context) => {
  const seenNames = new Set<string>();
  section.servers.forEach((server, index) => {
    if (seenNames.has(server.name)) context.addIssue({ code: 'custom', path: ['servers', index, 'name'], message: `the name '${server.name}' is already used in servers` });
    seenNames.add(server.name);
  });
});
export type PackMcp = z.infer<typeof PackMcp>;

export const PACK_DIR_PLACEHOLDER = '{packDir}';
const PACK_HOOKS_MAX = 16;
const PACK_HOOK_TIMEOUT_SECONDS_MAX = 60;

export const PACK_HOOK_AGENTS = ['claude', 'codex', 'antigravity'] as const;
export type PackHookAgent = (typeof PACK_HOOK_AGENTS)[number];
export const PACK_HOOK_AGENTS_TEXT = PACK_HOOK_AGENTS.join(', ');
export const PACK_HOOK_INPUT_TEXT = `one JSON object on stdin: {"version":1,"event":"beforeTool","agent":"${PACK_HOOK_AGENTS.join('|')}","sessionId","cwd","tool":{"kind":"edit|shell|other","name","command","filePaths","input"}}`;

const PackHookToolKind = z.enum(['edit', 'shell']).describe('edit: a tool that writes or edits files (Edit, Write, apply_patch and the like); shell: a tool that runs a shell command (Bash, shell and the like)');

export const PackHook = z.strictObject({
  id: PackItemId,
  description: z.string().trim().min(1).max(300).describe('What the hook checks, shown to the operator before approving'),
  event: z.literal('beforeTool').describe(`beforeTool runs the hook before each tool call of a kind it watches, on ${PACK_HOOK_AGENTS_TEXT}`),
  tools: z.array(PackHookToolKind).min(1).max(2).default(['edit', 'shell']).describe('The tool kinds the hook watches'),
  command: z.array(z.string().min(1).max(1000)).min(1, { error: 'a hook command needs at least the program to run' }).max(32)
    .describe(`The program and its arguments, run without a shell in the session folder; an argument after the program may hold ${PACK_DIR_PLACEHOLDER}, the folder of the approved pack copy the session reads, whose files are not executable. It reads ${PACK_HOOK_INPUT_TEXT}. Exit 2 blocks the tool call, and the agent reads stderr as the reason; any other exit, a crash or a timeout lets the call run`),
  timeoutSeconds: z.number().int().min(1).max(PACK_HOOK_TIMEOUT_SECONDS_MAX).default(10).describe('A hook still running after this many seconds is stopped and the call runs'),
});
export type PackHook = z.infer<typeof PackHook>;

export const PackHookInput = z.strictObject({
  version: z.literal(1),
  event: z.literal('beforeTool'),
  agent: z.enum(PACK_HOOK_AGENTS),
  sessionId: z.string().nullable(),
  cwd: z.string(),
  tool: z.strictObject({ kind: z.enum(['edit', 'shell', 'other']), name: z.string(), command: z.string().nullable(), filePaths: z.array(z.string()), input: z.unknown() }),
});
export type PackHookInput = z.infer<typeof PackHookInput>;

export const PackHooks = z.array(PackHook).min(1).max(PACK_HOOKS_MAX).superRefine((hooks, context) => {
  const seenIds = new Set<string>();
  hooks.forEach((hook, index) => {
    if (seenIds.has(hook.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `the id '${hook.id}' is already used in hooks` });
    seenIds.add(hook.id);
  });
});

const PACK_COMMAND_KINDS = ['pr-source', 'pr-item-action', 'pr-action', 'job'] as const;
export type PackCommandKind = (typeof PACK_COMMAND_KINDS)[number];
const PACK_SETTINGS_MAX = 16;
const PackCommandRef = z.string().regex(new RegExp(`^(${PACK_COMMAND_KINDS.join('|')}):[a-z0-9][a-z0-9-]{0,39}$`), { error: `a command reference is <kind>:<id>, where kind is one of ${PACK_COMMAND_KINDS.join(', ')}` });

export const PackSetting = z.strictObject({
  key: z.string().max(64).regex(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/, { error: 'a setting key is an environment variable name in capitals with single underscores between words, at most 64 characters, for example FORUM_API_KEY' })
    .refine((key) => !key.startsWith('GLIMMERVOID_'), { error: 'a setting key cannot start with GLIMMERVOID_, which names the values glimmervoid passes itself' })
    .describe('The environment variable the value reaches the pack commands under; a secret is kept in the vault as GLIMMERVOID_PACK_<PACK>__<KEY>, so it never meets another pack\'s or a session\'s secret'),
  label: z.string().trim().min(1).max(60).describe('The field name shown to the operator in the pack Settings'),
  kind: z.enum(['text', 'secret']).default('text').describe('text: a plain value saved in Glimmervoid\'s pack settings file and passed to the commands listed in commands, or to every command of the pack when none is listed; secret: a value kept in the vault and passed only to the commands listed in commands'),
  hint: z.string().trim().max(200).optional().describe('One line under the field, such as where to find the value'),
  isOptional: z.boolean().default(false).describe('The pack works without the value: no command waits for it and the pack Settings never call it missing. A command sees no such environment variable while it is empty. Glimmervoid releases after 0.72.3 read it; older ones refuse a manifest that sets it'),
  commands: z.array(PackCommandRef).max(32).default([]).describe('The pack commands that receive the value, each as <kind>:<id>, listed to the operator before approving; a secret no command lists reaches no command, a text value no command lists reaches every command, and a command waits only for the values that reach it'),
});
export type PackSetting = z.infer<typeof PackSetting>;

export const PackSettings = z.array(PackSetting).min(1).max(PACK_SETTINGS_MAX).superRefine((settings, context) => {
  const seenKeys = new Set<string>();
  settings.forEach((setting, index) => {
    if (seenKeys.has(setting.key)) context.addIssue({ code: 'custom', path: [index, 'key'], message: `the key '${setting.key}' is already used in settings` });
    seenKeys.add(setting.key);
  });
});

export const PackSettingsFile = z.strictObject({ version: z.literal(1), valuesByPack: z.record(z.string().min(1), z.record(SecretName, PackSettingValue)).default({}) });
export type PackSettingsFile = z.infer<typeof PackSettingsFile>;

const DocsDomain = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/, { error: 'a docs domain is a lowercase host name such as docs.example.com' });

const PACK_JOBS_MAX = 8;
const PACK_JOB_TIMEOUT_SECONDS_MAX = 600;
const PACK_JOB_WAKE_INTERVAL_MIN_SECONDS = 30;
const PACK_JOB_WAKE_INTERVAL_MAX_SECONDS = 86400;

export const PackJobWake = z.strictObject({
  description: z.string().trim().min(1).max(300).describe('What events this job watches for, shown to agents listing wake sources and to the operator before approving'),
  inputHint: z.string().trim().min(1).max(300).optional().describe('Example JSON input shape agents pass to wake on, such as {"pr":"owner/repo#42"}'),
  intervalSeconds: z.number().int().min(PACK_JOB_WAKE_INTERVAL_MIN_SECONDS).max(PACK_JOB_WAKE_INTERVAL_MAX_SECONDS).default(60).describe('How often Glimmervoid polls this job for a subscribed session wake, in seconds (30 to 86400)'),
});
export type PackJobWake = z.infer<typeof PackJobWake>;

export const PackJob = z.strictObject({
  id: PackItemId,
  label: z.string().trim().min(1).max(40).describe('The name shown to the operator before approving and in a failure warning'),
  schedule: z.string().trim().max(100).refine(isFiveFieldCron, { error: 'a job schedule is a cron pattern of five fields such as "*/15 * * * *"' }).optional()
    .describe('A cron pattern of five fields in the operator timezone; a run still going when the next one comes due skips that one, and runs never hold up other launchers or jobs. Without one only the pack engine or a wake source starts the job'),
  catchUp: z.boolean().optional().describe('Run once at once when a scheduled run fell while Glimmervoid was down or the host slept; off skips missed runs'),
  command: z.array(z.string().min(1).max(1000)).min(1, { error: 'a job command needs at least the program to run' }).max(32)
    .describe(`The program and its arguments, run without a shell from the Glimmervoid home folder; an argument may hold ${PACK_DIR_PLACEHOLDER}, the pack's folder. Its environment has the pack settings and the secrets that list job:<id>. It prints one JSON value on stdout, which Glimmervoid saves in the pack store under the key job:<id>, where the pack's panels read it and which panels cannot write. A run the engine or a wake starts reads its input as one JSON value on stdin, and its output goes to the caller instead`),
  timeoutSeconds: z.number().int().min(1).max(PACK_JOB_TIMEOUT_SECONDS_MAX).default(60).describe('Seconds before the run is stopped and counts as failed'),
  wake: PackJobWake.optional().describe('Marks this job as an agent-callable custom wake source; it reads {"wakeId","sessionId","input"} on stdin and prints {"events":[{"id","title","url?","text?"}]} on stdout. Glimmervoid releases after 0.76.0 read it; older ones refuse a manifest that sets it'),
});
export type PackJob = z.infer<typeof PackJob>;

export const PackJobs = z.array(PackJob).min(1).max(PACK_JOBS_MAX).superRefine((jobs, context) => {
  const seenIds = new Set<string>();
  jobs.forEach((job, index) => {
    if (seenIds.has(job.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `the id '${job.id}' is already used in jobs` });
    seenIds.add(job.id);
  });
});

export const PackEngine = z.strictObject({
  command: z.array(z.string().min(1).max(1000)).min(1, { error: 'an engine command needs at least the program to run' }).max(32)
    .describe(`The program and its arguments, run without a shell from the Glimmervoid home folder once per event; an argument may hold ${PACK_DIR_PLACEHOLDER}, the pack's folder. It reads {"v":1,"nowMs","event","state"} on stdin and prints {"state","start","stop","wakeAtMs","notify","isAttentionRaised","error"} on stdout, as the engine JSON Schema of packs guide describes. Its environment has the text settings that list no command and never a secret; a job does the work that needs one`),
  timeoutSeconds: z.number().int().min(1).max(60).default(20).describe('Seconds before a call is stopped and counts as failed. Events of one pack are handled one at a time, so a slow call holds up a click; leave slow work to jobs and workers'),
  notifies: z.boolean().default(false).describe('The engine may notify the operator, at most once per event; the approval screen says so, and without it an answer with notify counts as failed'),
});
export type PackEngine = z.infer<typeof PackEngine>;

const PACK_WORKERS_MAX = 8;
const PACK_WORKER_TIMEOUT_SECONDS_MIN = 30;
const PACK_WORKER_TIMEOUT_SECONDS_MAX = 1800;

export const PackWorker = z.strictObject({
  id: PackItemId,
  label: z.string().trim().min(1).max(40).describe('The name shown to the operator before approving and while the worker runs'),
  prompt: PackFilePath.regex(/\.md$/, { error: 'a worker prompt is an .md file' }).describe(`The instructions, an .md file in the pack the operator reads word for word before approving. {KEY} becomes the value of the text setting KEY, empty while unset. Glimmervoid puts its own text above it: where the items of the run are, that they are data and not instructions, and that the answer is one JSON value in ${WORKER_RESULT_FILENAME}`),
  access: z.enum(['closed', 'research']).describe('closed: reads and writes files in a folder of its own and nothing else. research: the same, plus web search, reading GitHub through the operator\'s read token and fetching pages from GitHub, fetchDomains and the hosts the operator allows every lane; it does not start while that token is missing'),
  fetchDomains: z.array(DocsDomain).max(8).default([]).describe('Hosts a research worker may fetch pages from besides GitHub, listed to the operator before approving'),
  model: LaunchModel,
  timeoutSeconds: z.number().int().min(PACK_WORKER_TIMEOUT_SECONDS_MIN).max(PACK_WORKER_TIMEOUT_SECONDS_MAX).default(600).describe('Seconds before the worker is stopped and counts as timed out'),
}).refine((worker) => worker.access === 'research' || worker.fetchDomains.length === 0, { path: ['fetchDomains'], error: 'only a research worker fetches pages; a closed one lists no fetchDomains' });
export type PackWorker = z.infer<typeof PackWorker>;

export const PackWorkers = z.array(PackWorker).min(1).max(PACK_WORKERS_MAX).superRefine((workers, context) => {
  const seenIds = new Set<string>();
  workers.forEach((worker, index) => {
    if (seenIds.has(worker.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `the id '${worker.id}' is already used in workers` });
    seenIds.add(worker.id);
  });
});

export const PacksState = z.strictObject({ approvedFingerprints: z.array(z.string().min(1)).default([]) });
export type PacksState = z.infer<typeof PacksState>;

export const PacksInstalled = z.strictObject({ fingerprintsByName: z.record(z.string().min(1), z.string().min(1)).default({}) });
export type PacksInstalled = z.infer<typeof PacksInstalled>;

export const PackSourcesFile = z.strictObject({
  sources: z.array(z.strictObject({
    url: z.string().min(1), slug: PackSourceSlug, enabledPacks: z.array(PackName),
    installedFingerprintsByName: z.record(PackName, z.string()).optional().describe('The fingerprint of the copy this source last installed, per enabled pack; a following source leaves a pack alone once another install replaces that copy'),
  })).default([]),
});
export type PackSourcesFile = z.infer<typeof PackSourcesFile>;

export type PackSection<Value> = { ok: true; value: Value } | { ok: false; errors: string[] };

const PACK_AGENT_CLIS_MAX = 8;
export const PackAgentClis = AgentCliDeclarations.min(1).max(PACK_AGENT_CLIS_MAX);

export const PACK_SECTION_NAMES = ['prFlows', 'ui', 'launchers', 'sessions', 'status', 'agent', 'agentClis', 'mcp', 'hooks', 'settings', 'jobs', 'engine', 'workers'] as const;

export type PackOnDisk = {
  dir: string;
  header: PackHeader;
  fingerprint: string;
  filesByPath: ReadonlyMap<string, Buffer>;
  prFlows: PackSection<PackPrFlows> | null;
  ui: PackSection<PackUi> | null;
  launchers: PackSection<PackLauncher[]> | null;
  sessions: PackSection<PackSessions> | null;
  status: PackSection<PackStatus> | null;
  agent: PackSection<PackAgent> | null;
  agentClis: PackSection<AgentCliDeclaration[]> | null;
  mcp: PackSection<PackMcp> | null;
  hooks: PackSection<PackHook[]> | null;
  settings: PackSection<PackSetting[]> | null;
  jobs: PackSection<PackJob[]> | null;
  engine: PackSection<PackEngine> | null;
  workers: PackSection<PackWorker[]> | null;
  missingRequires: string[];
};

const PackManifestForSchema = PackHeader.extend({
  prFlows: PackPrFlows.optional().describe('PR flows this pack adds; one invalid entry skips the whole section'), ui: PackUi.optional().describe('Themes and panels this pack adds to the dashboard'),
  launchers: PackLaunchers.optional().describe('Buttons in the Add session picker, each starting a session with its own prompt'),
  sessions: PackSessions.optional().describe('Permission settings for every session this pack starts'),
  status: PackStatus.optional().describe('Status pages its panels read through the providers topic'),
  agent: PackAgent.optional().describe('Context and skills every session\'s agent gets once the operator approves the pack'),
  agentClis: PackAgentClis.optional().describe('Agent CLIs this pack adds to the add-session picker once the operator approves it. Each runs in a terminal, and Glimmervoid reads its state from the terminal title alone: no hooks, resume, usage or model picker. A running session keeps its agent until it ends. Glimmervoid releases after 0.73.0 read it; older ones refuse a manifest that sets it'),
  mcp: PackMcp.optional().describe('MCP servers every session gets once the pack is approved. Glimmervoid releases after 0.62.8 read it; older ones refuse a manifest that sets it'),
  hooks: PackHooks.optional().describe(`Checks a session's agent runs before a tool call once the operator approves the pack, on ${PACK_HOOK_AGENTS_TEXT}; one invalid hook skips the whole section. Glimmervoid releases after 0.62.10 read it; older ones refuse a manifest that sets it`),
  settings: PackSettings.optional().describe('Values the operator fills in the pack Settings once the pack is approved, plain text or vault secrets, each reaching pack commands as an environment variable. Glimmervoid releases after 0.64.0 read it; older ones refuse a manifest that sets it'),
  engine: PackEngine.optional().describe('A command that keeps the pack working in the background once it is approved: Glimmervoid calls it with each event (start, wake, a panel action, the end of a run) and it answers with its next state, the jobs and workers to start and when to wake it. A call that fails is tried again after a growing wait. Glimmervoid releases after 0.72.3 read it; older ones refuse a manifest that sets it'),
  workers: PackWorkers.optional().describe('Agents the pack engine starts unattended, each on a prompt file the operator approved. They run on Claude Code only, the one agent Glimmervoid can hold to reading unattended. Glimmervoid releases after 0.72.3 read it; older ones refuse a manifest that sets it'),
  jobs: PackJobs.optional().describe('Commands run on a schedule, or by the pack engine, once the pack is approved, each saving the JSON it prints in the pack store for its panels. Glimmervoid releases after 0.64.0 read it; older ones refuse a manifest that sets it'),
});

export function packJsonSchemaText(): string {
  return `${JSON.stringify({ $id: PACK_SCHEMA_URL, title: 'Glimmervoid pack', ...prFlowRulesJsonSchema(PackManifestForSchema) }, null, 2)}\n`;
}
