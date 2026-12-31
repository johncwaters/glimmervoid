import { DEFAULT_WHISPER_MODEL, DictationEngine, WHISPER_MODEL_LABELS, WhisperModel } from '../contracts/speech.ts';
import {
  DIRECTOR_COOLDOWN_SECONDS_RANGE,
  DIRECTOR_LEARNING_GOAL_RANGE,
  DIRECTOR_MAX_NUDGES_RANGE,
  DIRECTOR_MODES,
  DIRECTOR_SCOPES,
  DIRECTOR_USAGE_THRESHOLD_RANGE,
  LOOP_GUARD_ON_STUCK,
  LOOP_GUARD_SILENT_MINUTES_DEFAULT,
  LOOP_GUARD_SILENT_MINUTES_RANGE,
  LOOP_GUARD_TURNS_RANGE,
  SKIP_PERMISSIONS_BY_DEFAULT,
  USAGE_BUDGET_RANGE,
} from '../settings-ranges.ts';
import { DIRECTOR_DEFAULTS } from '../contracts/director.ts';
import { MACHINE_NOW, MACHINE_NEW_SESSIONS, MINUTES, READOUT, TURNS, USD, capitalizedOptions } from './registry-fields.ts';
import type { SettingsSection } from './registry-fields.ts';

export const MACHINE_TELEGRAM: SettingsSection = {
  id: 'machine-telegram',
  level: 'machine',
  parent: 'browser-notifications',
  title: 'Telegram',
  description: 'Session, review and PostHog alerts. A phone with push on gets session alerts there first.',
  legacyIds: ['telegram', 'notifications'],
  settings: [
    {
      id: 'telegram-bot-token', path: 'telegram.botToken', title: 'Bot token',
      description: 'Token from @BotFather in Telegram (send /newbot).',
      control: 'password', keywords: ['credential', 'api'], defaultValue: '', ...MACHINE_NOW,
    },
    {
      id: 'telegram-chat-id', path: 'telegram.chatId', title: 'Chat id',
      description: 'Chat the bot posts to: message.chat.id on its getUpdates page after you message it. Alerts start once both are saved.',
      control: 'text', keywords: ['destination', 'channel', 'phone', 'off dashboard', 'test', 'notifications'], defaultValue: '', status: 'telegram-delivery', ...MACHINE_NOW,
    },
    {
      id: 'telegram-accept-replies', path: 'telegram.acceptReplies', title: 'Take replies',
      description: 'Answer a session by replying to its alert. Works only in your private chat with the bot, so the chat id must be your own user id.',
      control: 'toggle', keywords: ['answer', 'approve', 'inbound', 'remote'], defaultValue: false, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SLACK: SettingsSection = {
  id: 'machine-slack',
  level: 'machine',
  parent: 'browser-notifications',
  title: 'Slack',
  description: 'Session alerts in one Slack channel.',
  settings: [
    {
      id: 'slack-webhook-url', path: 'slack.webhookUrl', title: 'Webhook URL',
      description: 'From your Slack app: Incoming Webhooks, Add New Webhook. Alerts start once saved.',
      control: 'password', keywords: ['credential', 'channel', 'hooks.slack.com', 'phone', 'off dashboard', 'notifications'], defaultValue: '', ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SESSIONS: SettingsSection = {
  id: 'machine-sessions',
  level: 'machine',
  title: 'Sessions',
  description: 'Where sessions start, when they wait for you, and what is cleaned up after them.',
  legacyIds: ['machine-general', 'general', 'machine-repositories', 'repos', 'repositories', 'machine-worktrees', 'machine-session-review', 'machine-plan-gate'],
  settings: [
    {
      id: 'repository-roots', path: 'repoRoots', title: 'Repository roots',
      description: 'Folders scanned for projects when adding a session.',
      control: 'list', keywords: ['folders', 'project discovery'], defaultValue: [],
      listPlaceholder: 'Repository root path', listEmptyText: 'No repository roots configured.', ...MACHINE_NOW,
    },
    {
      id: 'plan-gate-enabled', path: 'planGate.enabled', title: 'Approve plans on the dashboard',
      description: 'Hold a proposed plan from Claude Code or Codex on its card until you decide. Other agents ask in the terminal.',
      control: 'toggle', keywords: ['plan mode', 'approve', 'reject', 'exit plan mode', 'plan approval'], defaultValue: false, ...MACHINE_NOW,
    },
    {
      id: 'session-review-agent', path: 'sessionReview.agent', title: 'Reviewer agent',
      description: 'Agent the Review button in Changes starts, read-only. Codex and Antigravity see only the diff; Claude Code can also read the checkout.',
      control: 'select', options: [{ value: 'claude-code', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'antigravity', label: 'Antigravity' }], keywords: ['review', 'second opinion', 'lane'], defaultValue: 'claude-code', ...MACHINE_NOW,
    },
    {
      id: 'loop-guard-turns', path: 'loopGuard.maxTurnsWithoutProgress', title: 'Turns without progress',
      description: 'Act on a session after this many turns in a row change nothing and get no input. Zero turns this off.',
      control: 'number', range: LOOP_GUARD_TURNS_RANGE, unit: TURNS, keywords: ['loop', 'stuck', 'guardrail', 'runaway', 'worktree'], defaultValue: null,
      nullable: true, zeroIsNull: true, ...MACHINE_NOW,
    },
    {
      id: 'loop-guard-silent-minutes', path: 'loopGuard.maxSilentMinutes', title: 'Minutes silent while running',
      description: 'Act on a running session after this many minutes with no hooks, transcript progress, or input. Zero turns this off.',
      control: 'number', range: LOOP_GUARD_SILENT_MINUTES_RANGE, unit: MINUTES, keywords: ['loop', 'stuck', 'stale', 'silent', 'hung', 'watchdog', 'timeout'], defaultValue: LOOP_GUARD_SILENT_MINUTES_DEFAULT,
      nullable: true, zeroIsNull: true, ...MACHINE_NOW,
    },
    {
      id: 'loop-guard-on-stuck', path: 'loopGuard.onStuck', title: 'When a session is stuck',
      description: 'Flag asks for your attention; Stop also ends the session.',
      control: 'select', options: capitalizedOptions(LOOP_GUARD_ON_STUCK), keywords: ['loop', 'stuck', 'guardrail'], defaultValue: 'flag',
      visibleWhen: { anyOf: [{ path: 'loopGuard.maxTurnsWithoutProgress', isSet: true }, { path: 'loopGuard.maxSilentMinutes', isSet: true }] }, ...MACHINE_NOW,
    },
    {
      id: 'link-previews', path: 'linkPreviews', title: 'Link page previews',
      description: 'Fetch a page from this machine to show its title and icon when you rest the pointer on its link.',
      control: 'toggle', keywords: ['links', 'preview', 'title', 'favicon', 'hover', 'privacy'], defaultValue: true, ...MACHINE_NOW,
    },
    {
      id: 'branch-gc-delete-unmerged', path: 'branchGc.deleteUnmerged', title: 'Delete unmerged branches',
      description: 'Also delete stale remote branches with no proof they were merged.',
      control: 'toggle', keywords: ['git', 'cleanup', 'orphan', 'worktrees'], danger: true,
      warning: 'Enabling this control lets branch cleanup delete stale remote branches without merge proof.',
      legacyIds: [
        { sectionId: 'machine-safety', settingId: 'branch-gc-delete-unmerged' },
      ],
      defaultValue: false, ...MACHINE_NOW,
    },
    {
      id: 'hidden-agents', path: 'hiddenAgents', title: 'Agents in Add Session',
      description: 'Agents the Add Session picker offers. The default agent always stays.',
      control: 'agent-visibility', keywords: ['agents', 'picker', 'hide', 'show', 'add session', 'antigravity', 'codex', 'claude'], defaultValue: [], ...MACHINE_NOW,
    },
    {
      id: 'director-enabled', path: 'director.enabled', title: 'Director mode supervisor',
      description: 'Opt-in supervisor that watches stopped sessions, learns working rules, and proposes or sends obvious next steps.',
      control: 'toggle', keywords: ['director', 'supervisor', 'autonomous', 'learning', 'nudge', 'lessons'], defaultValue: DIRECTOR_DEFAULTS.enabled, ...MACHINE_NOW,
    },
    {
      id: 'director-mode', path: 'director.mode', title: 'Director mode',
      description: 'Learning asks before sending until calibrated; Autonomous sends unmistakable next steps directly.',
      control: 'select', options: capitalizedOptions(DIRECTOR_MODES), keywords: ['director', 'learning', 'autonomous'], defaultValue: DIRECTOR_DEFAULTS.mode,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'director-scope', path: 'director.scope', title: 'Director session scope',
      description: 'Which interactive sessions Director watches when they stop. Ephemeral lanes and shell sessions are always excluded.',
      control: 'select', options: capitalizedOptions(DIRECTOR_SCOPES), keywords: ['director', 'scope', 'pinned', 'selected'], defaultValue: DIRECTOR_DEFAULTS.scope,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'director-pinned-sessions', path: 'director.pinnedSessionIds', title: 'Director pinned sessions',
      description: 'Session ids Director watches when scope is Pinned.',
      control: 'list', keywords: ['director', 'pinned', 'sessions', 'filter'], defaultValue: [...DIRECTOR_DEFAULTS.pinnedSessionIds],
      listPlaceholder: 'Session id', listEmptyText: 'No pinned sessions configured.',
      visibleWhen: [{ path: 'director.enabled', isSet: true }, { path: 'director.scope', equals: 'pinned' }], ...MACHINE_NOW,
    },
    {
      id: 'director-selected-projects', path: 'director.selectedProjects', title: 'Director selected projects',
      description: 'Project paths or session ids Director watches when scope is Selected.',
      control: 'list', keywords: ['director', 'projects', 'filter'], defaultValue: [...DIRECTOR_DEFAULTS.selectedProjects],
      listPlaceholder: 'Project path or session id', listEmptyText: 'No projects selected.',
      visibleWhen: [{ path: 'director.enabled', isSet: true }, { path: 'director.scope', equals: 'selected' }], ...MACHINE_NOW,
    },
    {
      id: 'director-learning-goal', path: 'director.learningGoal', title: 'Director learning goal',
      description: 'Approved proposals required before Learning mode graduates to Autonomous mode.',
      control: 'number', range: DIRECTOR_LEARNING_GOAL_RANGE, unit: { label: 'approvals', storedPerDisplay: 1 }, keywords: ['director', 'learning', 'goal', 'ramp'], defaultValue: DIRECTOR_DEFAULTS.learningGoal,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'director-usage-threshold', path: 'director.usageThresholdPercent', title: 'Director usage guard threshold',
      description: 'Pause Director supervision when active account usage reaches this percentage.',
      control: 'number', range: DIRECTOR_USAGE_THRESHOLD_RANGE, unit: { label: '%', storedPerDisplay: 1 }, keywords: ['director', 'usage', 'guard', 'limit', 'quota'], defaultValue: DIRECTOR_DEFAULTS.usageThresholdPercent,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'director-max-nudges', path: 'director.maxNudgesPerSession', title: 'Director max nudges per session',
      description: 'Maximum automatic follow-ups Director may send to one session before waiting for operator input.',
      control: 'number', range: DIRECTOR_MAX_NUDGES_RANGE, unit: { label: 'nudges', storedPerDisplay: 1 }, keywords: ['director', 'loop', 'cap', 'retry'], defaultValue: DIRECTOR_DEFAULTS.maxNudgesPerSession,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'director-cooldown', path: 'director.cooldownSeconds', title: 'Director cooldown',
      description: 'Minimum wait between Director actions on the same session.',
      control: 'number', range: DIRECTOR_COOLDOWN_SECONDS_RANGE, unit: { label: 'seconds', storedPerDisplay: 1 }, keywords: ['director', 'cooldown', 'throttle'], defaultValue: DIRECTOR_DEFAULTS.cooldownSeconds,
      visibleWhen: { path: 'director.enabled', isSet: true }, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_ACCOUNTS: SettingsSection = {
  id: 'machine-accounts',
  level: 'machine',
  title: 'Accounts',
  description: 'Each account is its own login. The default account is the one new sessions start under. Settings, skills, plugins, MCP servers and conversations are shared between them.',
  legacyIds: ['accounts', 'lanes-background-jobs'],
  settings: [
    {
      id: 'agent-accounts', path: 'status:agent-accounts', title: 'Agent accounts',
      description: 'The default account is the one new sessions start under.',
      control: 'readonly', keywords: ['claude', 'codex', 'login', 'sign in', 'organization', 'team', 'account', 'switch', 'plan', 'limits'], status: 'agent-accounts', ...READOUT,
    },
    {
      id: 'lane-accounts', path: 'status:lane-accounts', title: 'Background jobs',
      description: 'The Claude Code account each background job runs under, and so which plan pays. Jobs on another agent use the login of this machine.',
      control: 'readonly', keywords: ['claude', 'account', 'plan', 'billing', 'radar', 'packs', 'task titles', 'lanes'], status: 'lane-accounts', ...READOUT,
    },
  ],
};

export const MACHINE_SAFETY: SettingsSection = {
  id: 'machine-safety',
  level: 'machine',
  title: 'Permissions',
  description: 'What agents may do without asking, and what they may never reach.',
  legacyIds: ['machine-guardrails', 'lanes-unattended', 'unattended'],
  settings: [
    {
      id: 'skip-permissions-by-default', path: 'skipPermissionsByDefault', title: 'Skip permission prompts by default',
      description: 'For projects that set no choice of their own. Ignored when the server runs as root, unless it starts with IS_SANDBOX=1.',
      control: 'toggle', keywords: ['permissions', 'yolo', 'dangerously', 'sane yolo'], danger: true,
      warning: 'Enabling this control lets agents edit files and run shell commands without asking, and restarts running sessions that inherit it.',
      defaultValue: SKIP_PERMISSIONS_BY_DEFAULT, ...MACHINE_NOW,
    },
    {
      id: 'sane-yolo', path: 'saneYolo', title: 'Sane YOLO',
      description: 'Block catastrophic commands and credential reads in every session that supports it.',
      control: 'toggle', keywords: ['permissions', 'yolo', 'safety'], defaultValue: true, ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'sane-yolo-unreadable-paths', path: 'saneYoloUnreadablePaths', title: 'Unreadable folders',
      description: 'Extra files and folders agents may not read. ~ is your home folder.',
      control: 'list', keywords: ['guardrails', 'secrets', 'credentials', 'sane yolo'], defaultValue: [],
      listPlaceholder: '~/folder', listEmptyText: 'Only the built-in credential list is unreadable.', ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'sandbox-allowed-hosts', path: 'sandboxAllowedHosts', title: 'Sandbox allowed hosts',
      description: 'Extra hosts a sandboxed session may reach, on top of the model, GitHub and package registry hosts.',
      control: 'list', keywords: ['sandbox', 'network', 'egress', 'domains', 'allow list', 'hosted', 'sane yolo'], defaultValue: [],
      listPlaceholder: 'example.com or *.example.com', listEmptyText: 'Only the built-in hosts are reachable.',
      visibleWhen: { path: 'sessionSandbox', equals: true }, ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'sandbox-weaker-network-isolation', path: 'sandboxWeakerNetworkIsolation', title: 'macOS certificate checks',
      description: 'Let a sandboxed session ask trustd, the macOS certificate service, to verify TLS. While off, gh and other Go tools fail those checks.',
      control: 'toggle', keywords: ['sandbox', 'trustd', 'tls', 'certificate', 'gh', 'go', 'macos', 'enableWeakerNetworkIsolation', 'sane yolo'], danger: true,
      warning: 'Enabling this opens a data exfiltration path: trustd runs outside the sandbox and fetches the certificate status URLs a session hands it, on any host, past the sandbox allowed hosts.',
      defaultValue: false,
      visibleWhen: [{ path: 'sessionSandbox', equals: true }, { path: 'serverPlatform', equals: 'darwin' }], ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'lanes-fetch-domains', path: 'lanes.fetchDomains', title: 'Extra fetch domains',
      description: 'Domains background jobs may fetch pages from, beyond GitHub and posthog.com.',
      control: 'list', keywords: ['web', 'fetch', 'domains', 'allowlist', 'privacy'], defaultValue: [],
      listPlaceholder: 'docs.example.com', listEmptyText: 'Only the built-in domains.', ...MACHINE_NOW,
      legacyIds: [
        { sectionId: 'machine-vault', settingId: 'lanes-fetch-domains' },
        { sectionId: 'machine-privacy', settingId: 'lanes-fetch-domains' },
      ],
    },
  ],
};

export const MACHINE_VAULT: SettingsSection = {
  id: 'machine-vault',
  level: 'machine',
  title: 'Vault',
  description: 'Where agents read secrets from, and which projects may read each one.',
  legacyIds: ['machine-secrets'],
  settings: [
    {
      id: 'vault-source', path: 'vault.manager', title: 'Source',
      description: 'Where agents read the secrets you allow. The Glimmervoid vault keeps them encrypted on this machine; you type each one when an agent first asks.',
      control: 'select', options: [{ value: '1password', label: '1Password' }, { value: 'age', label: 'Glimmervoid vault' }], keywords: ['1password', 'age', 'password manager', 'secrets', 'headless', 'linux'], defaultValue: 'age', status: 'vault-connection', ...MACHINE_NOW,
    },
    {
      id: 'vault-look-in', path: 'vault.lookIn', title: 'Look in',
      description: 'The 1Password vault agents read secrets from, only for the names you allow.',
      control: 'text', keywords: ['1password', 'password manager', 'secrets', 'source', 'op'], defaultValue: '',
      visibleWhen: { path: 'vault.manager', equals: '1password' }, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_GITHUB: SettingsSection = {
  id: 'machine-github',
  level: 'machine',
  title: 'GitHub',
  description: 'The account sessions push and open pull requests as, and the key that signs their commits.',
  legacyIds: ['lanes-github-access', 'machine-home'],
  settings: [
    {
      id: 'github-read-token', path: 'github.readToken', title: 'GitHub read token',
      legacyIds: [{ sectionId: 'machine-vault', settingId: 'github-read-token' }],
      description: 'Read-only fine-grained token background jobs use for gh. Pack research agents need it.',
      control: 'password', keywords: ['credential', 'token', 'gh', 'pull requests'], defaultValue: '', ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_DICTATION: SettingsSection = {
  id: 'machine-dictation',
  level: 'machine',
  parent: 'browser-camera',
  title: 'Dictation',
  description: 'What turns your speech into text.',
  settings: [
    {
      id: 'dictation-engine', path: 'dictationEngine', title: 'Dictation engine',
      legacyIds: [{ sectionId: 'machine-dictation', settingId: 'whisper-engine' }],
      description: 'Browser uses the on-device recognition of Chrome, Edge or Firefox. Whisper runs on this machine, and your audio goes nowhere else.',
      control: 'select', presentation: 'segmented', options: capitalizedOptions(DictationEngine.options), keywords: ['voice', 'speech', 'whisper', 'microphone', 'transcribe', 'stt', 'install', 'download', 'test'], defaultValue: 'browser', ...MACHINE_NOW,
    },
    {
      id: 'dictation-whisper-model', path: 'dictationWhisperModel', title: 'Whisper model',
      description: 'Larger models hear more accurately and take longer. English models hear English only.',
      control: 'select', options: WhisperModel.options.map((model) => ({ value: model, label: WHISPER_MODEL_LABELS[model] })), keywords: ['voice', 'speech', 'whisper', 'language', 'accuracy'], defaultValue: DEFAULT_WHISPER_MODEL,
      visibleWhen: { path: 'dictationEngine', equals: 'whisper' }, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SERVER: SettingsSection = {
  id: 'machine-server',
  level: 'machine',
  title: 'System',
  description: 'The Glimmervoid server on this machine, and the devices that reach it.',
  legacyIds: ['machine-remote', 'machine-hosts'],
  settings: [
    {
      id: 'server-power', path: 'status:server-power', title: 'Restart or shut down',
      description: 'Ends every running session first.',
      control: 'readonly', keywords: ['power', 'restart', 'shutdown', 'stop', 'quit', 'reboot', 'server'],
      status: 'server-power', ...READOUT,
    },
    {
      id: 'pair-phone', path: 'status:pair-phone', title: 'Pair a phone',
      description: 'Scan to open this dashboard on a phone. One use, 10 minutes.',
      control: 'readonly', keywords: ['phone', 'mobile', 'pair', 'device', 'qr', 'link', 'remote', 'tailscale', 'server'], status: 'pair-phone', ...READOUT,
    },
    {
      id: 'remote-setup', path: 'status:remote-setup', title: 'Remote host setup',
      description: 'Start a session that helps you run Glimmervoid on another Linux machine over ssh.',
      control: 'readonly', keywords: ['remote', 'ssh', 'server', 'devbox', 'tailscale', 'pair', 'host'], status: 'remote-setup', ...READOUT,
      legacyIds: [{ sectionId: 'machine-sessions', settingId: 'remote-setup' }],
    },
  ],
};

export const MACHINE_UPDATES: SettingsSection = {
  id: 'machine-updates',
  level: 'machine',
  parent: 'machine-server',
  title: 'Updates',
  description: 'The running version and the newest one.',
  legacyIds: ['updates'],
  settings: [
    {
      id: 'update-actions', path: 'status:update-actions', title: 'Status and actions',
      legacyIds: ['update-summary', 'update-installed', 'update-latest', 'update-last-checked'].map((settingId) => ({ sectionId: 'machine-updates', settingId })),
      description: 'Running and newest versions, with update and restart.',
      control: 'readonly', keywords: ['version', 'available', 'current', 'check', 'restart', 'commit', 'installed', 'release', 'failure'],
      status: 'update-actions', ...READOUT,
    },
    {
      id: 'check-updates', path: 'checkForUpdates', title: 'Check for updates automatically',
      description: 'Check for a newer version at launch and every 15 minutes.',
      control: 'toggle', keywords: ['release', 'github'], defaultValue: true, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_USAGE: SettingsSection = {
  id: 'machine-usage',
  level: 'machine',
  title: 'Usage',
  description: 'Token accounting and estimated-cost budgets.',
  legacyIds: ['usage'],
  settings: [
    {
      id: 'usage-enabled', path: 'usage.enabled', title: 'Track token usage',
      description: 'Read local agent transcripts for the Usage tab and session cards.',
      control: 'toggle', keywords: ['tokens', 'cost'], defaultValue: true, status: 'usage-last-report', ...MACHINE_NOW,
    },
    {
      id: 'usage-daily-budget', path: 'usage.budget.dailyUsd', title: 'Daily budget',
      description: 'Estimated daily spend to track in Usage and pause at, or none at zero.',
      control: 'number', range: USAGE_BUDGET_RANGE, unit: USD, keywords: ['spend', 'limit'], defaultValue: null,
      integer: false, nullable: true, zeroIsNull: true, step: 0.01, ...MACHINE_NOW,
    },
    {
      id: 'usage-monthly-budget', path: 'usage.budget.monthlyUsd', title: 'Monthly budget',
      description: 'Estimated monthly spend to track in Usage and pause at, or none at zero.',
      control: 'number', range: USAGE_BUDGET_RANGE, unit: USD, keywords: ['spend', 'limit'], defaultValue: null,
      integer: false, nullable: true, zeroIsNull: true, step: 0.01, ...MACHINE_NOW,
    },
    {
      id: 'usage-budget-pause', path: 'usage.budget.pauseAtLimit', title: 'Pause at budget',
      description: 'At 100% of a budget, snooze live sessions and hold agent spawns and wakes until the day or month rolls over.',
      control: 'toggle', keywords: ['spend', 'stop', 'limit', 'cap'], defaultValue: false, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_PRIVACY: SettingsSection = {
  id: 'machine-privacy',
  level: 'machine',
  parent: 'machine-server',
  title: 'Privacy',
  description: 'What Glimmervoid sends about itself.',
  legacyIds: ['privacy', 'telemetry'],
  settings: [
    {
      id: 'telemetry-enabled', path: 'telemetry.enabled', title: 'Send usage data',
      description: 'Sent under a random install id, never with prompts, paths, notice text or terminal output, and never sold. GLIMMERVOID_TELEMETRY=0, DO_NOT_TRACK=1 or CI=true also turn it off.',
      control: 'toggle', keywords: ['telemetry', 'analytics', 'tracking', 'opt out'], defaultValue: true, ...MACHINE_NOW,
    },
  ],
};
