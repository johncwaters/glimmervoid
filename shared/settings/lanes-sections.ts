import { MACHINE_NOW, READOUT } from './registry-fields.ts';
import type { SettingsSection } from './registry-fields.ts';

export const LANES_BACKGROUND_JOBS: SettingsSection = {
  id: 'lanes-background-jobs',
  level: 'lanes',
  title: 'Background jobs',
  description: 'The Claude Code account each lane runs under, and which plan pays for it. Lanes running another agent use this machine\'s login.',
  settings: [
    {
      id: 'lane-accounts', path: 'status:lane-accounts', title: 'Lane accounts',
      description: 'A lane that follows the default moves with it when you change the default on the Accounts page.',
      control: 'readonly', keywords: ['claude', 'account', 'plan', 'billing', 'radar', 'packs', 'task titles', 'lanes'], status: 'lane-accounts', ...READOUT,
    },
  ],
};

const POSTHOG_ENABLED = { path: 'posthog.enabled', equals: true } as const;

export const LANES_POSTHOG: SettingsSection = {
  id: 'lanes-posthog',
  level: 'lanes',
  title: 'PostHog',
  description: 'Error monitoring, investigations and traffic-spike alerts.',
  legacyIds: ['lanes', 'posthog'],
  settings: [
    {
      id: 'posthog-enabled', path: 'posthog.enabled', title: 'Enable PostHog monitoring',
      description: 'Watch PostHog error tracking and investigate issues that move.',
      control: 'toggle', keywords: ['errors', 'monitoring'], defaultValue: false, ...MACHINE_NOW,
    },
    {
      id: 'posthog-host', path: 'posthog.host', title: 'Host',
      description: 'PostHog cloud or self-hosted URL.',
      control: 'text', keywords: ['url', 'server'], defaultValue: 'https://us.posthog.com', visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
    {
      id: 'posthog-api-key', path: 'posthog.apiKey', title: 'Personal API key',
      description: 'Personal API key with read access to your projects.',
      control: 'password', keywords: ['credential', 'token'], defaultValue: '', visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
    {
      id: 'posthog-read-api-key', path: 'posthog.readApiKey', title: 'Read-only API key for the watcher',
      description: 'Personal API key with read scopes only. The watcher uses it to notice new errors, so Radar stops polling on a timer.',
      control: 'password', keywords: ['credential', 'token', 'watcher', 'read access'], defaultValue: '', visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
    {
      id: 'posthog-projects', path: 'posthog.projects', title: 'Projects',
      description: 'Project ids to watch, where empty watches all and none watches none.',
      control: 'list', keywords: ['project ids', 'filter'], defaultValue: 'all', valueKind: 'posthog-projects',
      listPlaceholder: 'Project id', listEmptyText: 'Every project the key can read.', visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
    {
      id: 'posthog-traffic-enabled', path: 'posthog.trafficSpikeEnabled', title: 'Traffic spike alerts',
      description: 'Alert when unique users jump above normal.',
      control: 'toggle', keywords: ['analytics', 'alert'], defaultValue: true, visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
    {
      id: 'posthog-auto-fix', path: 'posthog.autoFix', title: 'Attempt fixes for major issues',
      description: 'Let an agent fix an issue on a local branch, opening a pull request only after you approve.',
      control: 'toggle', keywords: ['automatic', 'pull request'], danger: true,
      warning: 'Enabling this control lets an agent that read PostHog error data edit code onto a local branch; nothing is pushed until you approve it.', defaultValue: false, visibleWhen: POSTHOG_ENABLED, ...MACHINE_NOW,
    },
  ],
};

export const LANES_MY_PRS: SettingsSection = {
  id: 'lanes-my-prs',
  level: 'lanes',
  title: 'My pull requests',
  description: 'Keep your own pull requests rebased, mergeable and merged, and run workflow rules on their events.',
  legacyIds: ['workflows', 'lanes-workflows', 'team-review', 'reviews', 'lanes-team-review'],
  settings: [
    {
      id: 'github-teams', path: 'github.teams', title: 'GitHub teams',
      description: 'GitHub teams used by workflow rules and pull request queries, as org/team-slug.',
      control: 'list', keywords: ['github', 'teams', 'pull requests'], defaultValue: [],
      listPlaceholder: 'org/team-slug', listEmptyText: 'No GitHub teams configured.', ...MACHINE_NOW,
    },
    {
      id: 'github-org', path: 'github.org', title: 'GitHub organization',
      description: 'Organization whose open pull requests of yours are tracked. Needed only when no GitHub team is set.',
      control: 'text', keywords: ['github', 'organization', 'org', 'pull requests'], defaultValue: '',
      visibleWhen: { path: 'github.teams', isSet: false }, ...MACHINE_NOW,
    },
    {
      id: 'github-auto-rebase-my-prs', path: 'github.autoRebaseMyPrs', title: 'Keep my pull requests rebased',
      description: 'Rebase your open pull requests when they fall behind their base branch.',
      control: 'toggle', keywords: ['rebase', 'update branch', 'behind', 'my prs'], danger: true,
      warning: 'Enabling this control rewrites your pull request branches on GitHub. Pull before you push from a local checkout of one.', defaultValue: false, ...MACHINE_NOW,
    },
    {
      id: 'workflows-enabled', path: 'workflows.enabled', title: 'Run workflows',
      description: 'Watch the repositories your rules name and run their actions.',
      control: 'toggle', keywords: ['pull requests', 'automation', 'master switch'], defaultValue: true, ...MACHINE_NOW,
    },
    {
      id: 'workflows-rules', path: 'status:workflow-rules', title: 'Workflow rules',
      description: 'Turn each workflow rule on or off.',
      control: 'readonly', keywords: ['pull requests', 'automation', 'github', 'rules'], status: 'workflows', ...READOUT,
    },
  ],
};
