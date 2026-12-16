import { DEFAULT_WHISPER_MODEL, DictationEngine, WHISPER_MODEL_LABELS, WhisperModel } from '../contracts/speech.ts';
import { LOOP_GUARD_ON_STUCK, LOOP_GUARD_TURNS_RANGE, SKIP_PERMISSIONS_BY_DEFAULT, USAGE_BUDGET_RANGE } from '../settings-ranges.ts';
import { MACHINE_NOW, MACHINE_NEW_SESSIONS, READOUT, TURNS, USD, capitalizedOptions } from './registry-fields.ts';
import type { SettingsSection } from './registry-fields.ts';

export const MACHINE_TELEGRAM: SettingsSection = {
  id: 'machine-telegram',
  level: 'machine',
  parent: 'browser-notifications',
  title: 'Telegram',
  description: 'One bot for session, review and PostHog alerts. A phone with push notifications on gets session alerts there, and Telegram only steps in when that push cannot be sent.',
  legacyIds: ['telegram', 'notifications'],
  settings: [
    {
      id: 'telegram-bot-token', path: 'telegram.botToken', title: 'Bot token',
      description: 'Token from @BotFather in Telegram (send /newbot).',
      control: 'password', keywords: ['credential', 'api'], defaultValue: '', ...MACHINE_NOW,
    },
    {
      id: 'telegram-chat-id', path: 'telegram.chatId', title: 'Chat id',
      description: 'Chat the bot posts to, read as message.chat.id from its getUpdates page after you message it. Session notifications send automatically once both bot token and chat id are saved.',
      control: 'text', keywords: ['destination', 'channel', 'phone', 'off dashboard', 'test'], defaultValue: '', status: 'telegram-delivery', ...MACHINE_NOW,
    },
    {
      id: 'telegram-accept-replies', path: 'telegram.acceptReplies', title: 'Take replies',
      description: 'Reply to an alert in Telegram to answer the question a session holds or send it text. Only messages you send in your private chat with the bot are read, so the chat id must be your own user id; group chats are never read.',
      control: 'toggle', keywords: ['answer', 'approve', 'inbound', 'remote'], defaultValue: false, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SLACK: SettingsSection = {
  id: 'machine-slack',
  level: 'machine',
  parent: 'browser-notifications',
  title: 'Slack',
  description: 'Session alerts posted to one Slack channel through an incoming webhook.',
  settings: [
    {
      id: 'slack-webhook-url', path: 'slack.webhookUrl', title: 'Webhook URL',
      description: 'Incoming webhook URL from your Slack app (Incoming Webhooks, Add New Webhook). Session notifications send automatically once saved.',
      control: 'password', keywords: ['credential', 'channel', 'hooks.slack.com', 'phone', 'off dashboard'], defaultValue: '', ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SESSION_REVIEW: SettingsSection = {
  id: 'machine-session-review',
  level: 'machine',
  parent: 'machine-sessions',
  title: 'Session review',
  description: 'The read-only reviewer the Review button in Changes starts on a session diff.',
  settings: [
    {
      id: 'session-review-agent', path: 'sessionReview.agent', title: 'Reviewer agent',
      description: 'Agent that reviews the diff. Pick one other than the session agent for a second opinion. Codex sees only the diff, not the checkout.',
      control: 'select', options: [{ value: 'claude-code', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }], keywords: ['review', 'second opinion', 'lane'], defaultValue: 'claude-code', ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_PLAN_GATE: SettingsSection = {
  id: 'machine-plan-gate',
  level: 'machine',
  parent: 'machine-sessions',
  title: 'Plan approval',
  description: 'Hold a plan an agent proposes until you approve or reject it on the dashboard.',
  settings: [
    {
      id: 'plan-gate-enabled', path: 'planGate.enabled', title: 'Approve plans on the dashboard',
      description: 'Claude Code waits on its proposed plan until you decide on the card. Codex shows the plan on the card, and your decision is typed into it. Other agents keep approving in the terminal.',
      control: 'toggle', keywords: ['plan mode', 'approve', 'reject', 'exit plan mode'], defaultValue: false, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_WORKTREES: SettingsSection = {
  id: 'machine-worktrees',
  level: 'machine',
  parent: 'machine-sessions',
  title: 'Worktrees',
  description: 'Session worktrees and branch cleanup.',
  settings: [
    {
      id: 'branch-gc-delete-unmerged', path: 'branchGc.deleteUnmerged', title: 'Delete unmerged branches',
      description: 'Also delete stale remote branches with no proof they were merged.',
      control: 'toggle', keywords: ['git', 'cleanup', 'orphan'], danger: true,
      warning: 'Enabling this control lets branch cleanup delete stale remote branches without merge proof.',
      legacyIds: [
        { sectionId: 'machine-safety', settingId: 'branch-gc-delete-unmerged' },
        { sectionId: 'machine-sessions', settingId: 'branch-gc-delete-unmerged' },
      ],
      defaultValue: false, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_SESSIONS: SettingsSection = {
  id: 'machine-sessions',
  level: 'machine',
  title: 'Sessions',
  description: 'How sessions start and where projects are found.',
  legacyIds: ['machine-general', 'general', 'machine-repositories', 'repos', 'repositories'],
  settings: [
    {
      id: 'loop-guard-turns', path: 'loopGuard.maxTurnsWithoutProgress', title: 'Turns without progress',
      description: 'Act on a session after this many turns in a row end with its worktree unchanged and no input from you, another session or a wake, or never at zero.',
      control: 'number', range: LOOP_GUARD_TURNS_RANGE, unit: TURNS, keywords: ['loop', 'stuck', 'guardrail', 'runaway'], defaultValue: null,
      nullable: true, zeroIsNull: true, ...MACHINE_NOW,
    },
    {
      id: 'loop-guard-on-stuck', path: 'loopGuard.onStuck', title: 'When a session is stuck',
      description: 'Flag asks for your attention; Stop also ends the session.',
      control: 'select', options: capitalizedOptions(LOOP_GUARD_ON_STUCK), keywords: ['loop', 'stuck', 'guardrail'], defaultValue: 'flag',
      visibleWhen: { path: 'loopGuard.maxTurnsWithoutProgress', isSet: true }, ...MACHINE_NOW,
    },
    {
      id: 'link-previews', path: 'linkPreviews', title: 'Link page previews',
      description: 'Resting the pointer on a terminal link for about 600 ms fetches that page from this machine to show its title and icon. Off, the link card shows the address only.',
      control: 'toggle', keywords: ['links', 'preview', 'title', 'favicon', 'hover', 'privacy'], defaultValue: true, ...MACHINE_NOW,
    },
    {
      id: 'repository-roots', path: 'repoRoots', title: 'Repository roots',
      description: 'Folders scanned for projects when adding a session.',
      control: 'list', keywords: ['folders', 'project discovery'], defaultValue: [],
      listPlaceholder: 'Repository root path', listEmptyText: 'No repository roots configured.', ...MACHINE_NOW,
    },
    {
      id: 'hidden-agents', path: 'hiddenAgents', title: 'Agents in Add Session',
      description: 'Agents left out of the Add Session picker. Switch an agent off here to hide it; the default agent always stays.',
      control: 'agent-visibility', keywords: ['agents', 'picker', 'hide', 'show', 'add session', 'gemini', 'qwen', 'copilot', 'opencode', 'goose', 'cursor'], defaultValue: [], ...MACHINE_NOW,
    },
    {
      id: 'custom-agents', path: 'status:custom-agents', title: 'Custom agents',
      description: 'Extra agent CLIs a session can run.',
      control: 'readonly', keywords: ['adapters', 'cli'], status: 'custom-agents', ...READOUT,
    },
  ],
};

export const MACHINE_HOME: SettingsSection = {
  id: 'machine-home',
  level: 'machine',
  title: 'General',
  description: 'Who Glimmervoid works as: your GitHub sign-in, git identity and commit signing.',
  settings: [],
};

export const MACHINE_ACCOUNTS: SettingsSection = {
  id: 'machine-accounts',
  level: 'machine',
  title: 'Accounts',
  description: 'Each account is its own login. Settings, skills, plugins, MCP servers and conversations are shared with this machine.',
  legacyIds: ['accounts'],
  settings: [
    {
      id: 'agent-accounts', path: 'status:agent-accounts', title: 'Agent accounts',
      description: 'The default account is the one new sessions start under.',
      legacyIds: [{ sectionId: 'machine-home', settingId: 'agent-accounts' }],
      control: 'readonly', keywords: ['claude', 'codex', 'login', 'sign in', 'organization', 'team', 'account', 'switch', 'plan', 'limits'], status: 'agent-accounts', ...READOUT,
    },
  ],
};

export const MACHINE_SAFETY: SettingsSection = {
  id: 'machine-safety',
  level: 'machine',
  title: 'Sane YOLO',
  description: 'What agents may do without asking, and what Sane YOLO blocks.',
  legacyIds: ['machine-guardrails', 'lanes-unattended', 'unattended'],
  settings: [
    {
      id: 'skip-permissions-by-default', path: 'skipPermissionsByDefault', title: 'Skip permission prompts by default',
      description: 'Skip agent permission prompts for projects that set no choice. A server running as root ignores this and starts agents with their own permission defaults, unless it starts with IS_SANDBOX=1.',
      control: 'toggle', keywords: ['permissions', 'yolo', 'dangerously'], danger: true,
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
      description: 'Extra files and folders agents may not read, where ~ is your home folder.',
      control: 'list', keywords: ['guardrails', 'secrets', 'credentials', 'sane yolo'], defaultValue: [],
      listPlaceholder: '~/folder', listEmptyText: 'Only the built-in credential list is unreadable.', ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'sandbox-allowed-hosts', path: 'sandboxAllowedHosts', title: 'Sandbox allowed hosts',
      description: 'Extra hosts a sandboxed session may reach, on top of the model, GitHub and package registry hosts. Only used when sessionSandbox is on.',
      control: 'list', keywords: ['sandbox', 'network', 'egress', 'domains', 'allow list', 'hosted'], defaultValue: [],
      listPlaceholder: 'example.com or *.example.com', listEmptyText: 'Only the built-in hosts are reachable.',
      visibleWhen: { path: 'sessionSandbox', equals: true }, ...MACHINE_NEW_SESSIONS,
    },
    {
      id: 'sandbox-weaker-network-isolation', path: 'sandboxWeakerNetworkIsolation', title: 'macOS certificate checks',
      description: 'Lets a sandboxed macOS session ask trustd, the macOS certificate service, to verify TLS. While off, gh and other Go tools fail TLS certificate checks inside a macOS session. Only used when sessionSandbox is on.',
      control: 'toggle', keywords: ['sandbox', 'trustd', 'tls', 'certificate', 'gh', 'go', 'macos', 'enableWeakerNetworkIsolation'], danger: true,
      warning: 'Enabling this opens a data exfiltration path: trustd runs outside the sandbox and fetches the certificate status URLs a session hands it, on any host, past the sandbox allowed hosts.',
      defaultValue: false,
      visibleWhen: [{ path: 'sessionSandbox', equals: true }, { path: 'serverPlatform', equals: 'darwin' }], ...MACHINE_NEW_SESSIONS,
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
      description: 'Where agents read the secrets you allow. The Glimmervoid vault keeps them encrypted on this machine with no password manager; you type each value on the request card the first time an agent asks.',
      control: 'select', options: [{ value: '1password', label: '1Password' }, { value: 'age', label: 'Glimmervoid vault' }], keywords: ['1password', 'age', 'password manager', 'secrets', 'headless', 'linux'], defaultValue: 'age', status: 'vault-connection', ...MACHINE_NOW,
    },
    {
      id: 'vault-look-in', path: 'vault.lookIn', title: 'Look in',
      description: 'The 1Password vault agents read secrets from, only for the names you allow. Opening Settings never asks 1Password; Test connection does.',
      control: 'text', keywords: ['1password', 'password manager', 'secrets', 'source', 'op'], defaultValue: '',
      visibleWhen: { path: 'vault.manager', equals: '1password' }, ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_GITHUB: SettingsSection = {
  id: 'machine-github',
  level: 'machine',
  title: 'GitHub',
  description: 'The GitHub account sessions clone, push and open pull requests as, and the key that signs their commits.',
  legacyIds: ['lanes-github-access'],
  settings: [
    {
      id: 'github-read-token', path: 'github.readToken', title: 'GitHub read token',
      legacyIds: [{ sectionId: 'machine-vault', settingId: 'github-read-token' }],
      description: 'Read-only fine-grained GitHub token lanes use for gh. Research agents of packs need it.',
      control: 'password', keywords: ['credential', 'token', 'gh', 'pull requests'], defaultValue: '', ...MACHINE_NOW,
    },
  ],
};

export const MACHINE_DICTATION: SettingsSection = {
  id: 'machine-dictation',
  level: 'machine',
  title: 'Dictation',
  description: 'Which speech engine turns your dictated words into text.',
  settings: [
    {
      id: 'dictation-engine', path: 'dictationEngine', title: 'Dictation engine',
      description: 'Browser uses the on-device speech recognition of Chrome, Edge or Firefox. Whisper runs on the machine Glimmervoid runs on; your audio goes there and nowhere else.',
      control: 'select', presentation: 'segmented', options: capitalizedOptions(DictationEngine.options), keywords: ['voice', 'speech', 'whisper', 'microphone', 'transcribe', 'stt'], defaultValue: 'browser', ...MACHINE_NOW,
    },
    {
      id: 'dictation-whisper-model', path: 'dictationWhisperModel', title: 'Whisper model',
      description: 'Larger models hear more accurately and take longer. English models hear English only.',
      control: 'select', options: WhisperModel.options.map((model) => ({ value: model, label: WHISPER_MODEL_LABELS[model] })), keywords: ['voice', 'speech', 'whisper', 'language', 'accuracy'], defaultValue: DEFAULT_WHISPER_MODEL,
      visibleWhen: { path: 'dictationEngine', equals: 'whisper' }, ...MACHINE_NOW,
    },
    {
      id: 'whisper-engine', path: 'status:speech-engine', title: 'Whisper',
      description: 'Download the engine and the chosen model, then try them with your microphone.',
      control: 'readonly', keywords: ['voice', 'speech', 'whisper', 'install', 'download', 'test', 'microphone'],
      status: 'speech-engine', visibleWhen: { path: 'dictationEngine', equals: 'whisper' }, ...READOUT,
    },
  ],
};

export const MACHINE_SERVER: SettingsSection = {
  id: 'machine-server',
  level: 'machine',
  title: 'Server',
  description: 'Restart or shut down the Glimmervoid server, or set it up on another machine.',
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
      description: 'Open this dashboard on a phone without a terminal. The link works once and expires in 10 minutes.',
      control: 'readonly', keywords: ['phone', 'mobile', 'pair', 'device', 'qr', 'link', 'remote', 'tailscale'], status: 'pair-phone', ...READOUT,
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
  title: 'Updates',
  description: 'Which version is running, and updating to the newest.',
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
  title: 'Privacy',
  description: 'What Glimmervoid sends about itself and where lanes may fetch.',
  legacyIds: ['privacy', 'telemetry'],
  settings: [
    {
      id: 'telemetry-enabled', path: 'telemetry.enabled', title: 'Send usage data',
      description: 'Helps us improve Glimmervoid. Sent under a random install id, never with prompts, paths, notice text or terminal output, and never sold. GLIMMERVOID_TELEMETRY=0, DO_NOT_TRACK=1 or CI=true turn it off regardless.',
      control: 'toggle', keywords: ['telemetry', 'analytics', 'tracking', 'opt out'], defaultValue: true, ...MACHINE_NOW,
    },
    {
      id: 'lanes-fetch-domains', path: 'lanes.fetchDomains', title: 'Extra fetch domains',
      description: 'Domains lanes may fetch pages from, beyond GitHub and posthog.com.',
      control: 'list', keywords: ['web', 'fetch', 'domains', 'allowlist'], defaultValue: [],
      listPlaceholder: 'docs.example.com', listEmptyText: 'Only the built-in domains.', ...MACHINE_NOW,
      legacyIds: [
        { sectionId: 'machine-vault', settingId: 'lanes-fetch-domains' },
      ],
    },
  ],
};
