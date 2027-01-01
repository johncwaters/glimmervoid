# Configuration reference

Every setting, config key and environment variable Glimmervoid reads. Generated from the code by `npm run docs:config`, so do not edit it by hand.

## Where the config lives

Glimmervoid uses `~/.glimmervoid/config.json`, creating it with defaults on first run. `GLIMMERVOID_HOME` moves that directory, and `GLIMMERVOID_CONFIG` (or `--config <path>`) points at another file, which must exist.

## Changing a setting

Use the dashboard Settings view, `glimmervoid settings set <key> <value>`, or edit `config.json` directly; the server reloads it on save. Rows marked **File-only** are not in the Settings view, though its search still finds them and shows their key.

Settings in `config.json` apply to this machine. A change to a setting in the tables below takes effect at once unless its row says it applies to new sessions or needs a server restart.

A block key such as `posthog` accepts more nested keys than listed here; `shared/contracts/config.ts` is the full schema.

## Settings

### Telegram

Session, review and PostHog alerts. A phone with push on gets session alerts there first.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `telegram.botToken` | Bot token | `""` | Token from @BotFather in Telegram (send /newbot). |
| `telegram.chatId` | Chat id | `""` | Chat the bot posts to: message.chat.id on its getUpdates page after you message it. Alerts start once both are saved. |
| `telegram.acceptReplies` | Take replies | `false` | Answer a session by replying to its alert. Works only in your private chat with the bot, so the chat id must be your own user id. |

### Slack

Session alerts in one Slack channel.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `slack.webhookUrl` | Webhook URL | `""` | From your Slack app: Incoming Webhooks, Add New Webhook. Alerts start once saved. |

### Dictation

What turns your speech into text.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `dictationEngine` | Dictation engine | `"browser"` | Browser uses the on-device recognition of Chrome, Edge or Firefox. Whisper runs on this machine, and your audio goes nowhere else. |
| `dictationWhisperModel` | Whisper model | `"base.en"` | Larger models hear more accurately and take longer. English models hear English only. |

### Sessions

Where sessions start, when they wait for you, and what is cleaned up after them.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `repoRoots` | Repository roots | `[]` | Folders scanned for projects when adding a session. |
| `planGate.enabled` | Approve plans on the dashboard | `false` | Hold a proposed plan from Claude Code or Codex on its card until you decide. Other agents ask in the terminal. |
| `sessionReview.agent` | Reviewer agent | `"claude-code"` | Agent the Review button in Changes starts, read-only. Codex and Antigravity see only the diff; Claude Code can also read the checkout. |
| `loopGuard.maxTurnsWithoutProgress` | Turns without progress | `null` | Act on a session after this many turns in a row change nothing and get no input. Zero turns this off. |
| `loopGuard.maxSilentMinutes` | Minutes silent while running | `30` | Act on a running session after this many minutes with no hooks, transcript progress, or input. Zero turns this off. |
| `loopGuard.onStuck` | When a session is stuck | `"flag"` | Flag asks for your attention; Stop also ends the session. |
| `linkPreviews` | Link page previews | `true` | Fetch a page from this machine to show its title and icon when you rest the pointer on its link. |
| `branchGc.deleteUnmerged` | Delete unmerged branches | `false` | Also delete stale remote branches with no proof they were merged. |
| `hiddenAgents` | Agents in Add Session | `[]` | Agents the Add Session picker offers. The default agent always stays. |
| `director.enabled` | Director mode supervisor | `false` | Opt-in supervisor that watches stopped sessions, learns working rules, and proposes or sends obvious next steps. |
| `director.mode` | Director mode | `"learning"` | Learning asks before sending until calibrated; Autonomous sends unmistakable next steps directly. |
| `director.scope` | Director session scope | `"all"` | Which interactive sessions Director watches when they stop. Ephemeral lanes and shell sessions are always excluded. |
| `director.pinnedSessionIds` | Director pinned sessions | `[]` | Session ids Director watches when scope is Pinned. |
| `director.selectedProjects` | Director selected projects | `[]` | Project paths or session ids Director watches when scope is Selected. |
| `director.learningGoal` | Director learning goal | `5` | Approved proposals required before Learning mode graduates to Autonomous mode. |
| `director.usageThresholdPercent` | Director usage guard threshold | `85` | Pause Director supervision when active account usage reaches this percentage. |
| `director.maxNudgesPerSession` | Director max nudges per session | `3` | Maximum automatic follow-ups Director may send to one session before waiting for operator input. |
| `director.cooldownSeconds` | Director cooldown | `120` | Minimum wait between Director actions on the same session. |
| `autoResume` | Auto-resume sessions on startup | `true` | Resume sessions that were live when Glimmervoid last stopped or crashed. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `spawnedSessionsMax` | Spawned sessions per session | `3` | Most sessions one session should have spawned and live at once; a spawn past it still starts, and its reply recommends queueing work until one finishes. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `viewTabOrder` | View order | `[]` | Order of the dashboard views, set by dragging rows in More. **File-only.** Set by dragging rows in More. |
| `viewKeys` | View buttons | `["usage"]` | Views with a button between Focus and More on a computer, at most 2, longest pinned first. **File-only.** Set by the pins in More. |
| `phoneViewKeys` | Phone view button | `["display"]` | View with a button between Session and More on a phone, at most 1. **File-only.** Set by the pins in More on the phone. |
| `sessionReview.model` | Reviewer model | `""` | Model name passed to the reviewer agent. Empty uses that agent default. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `debugMode` | Debug mode | `false` | Show session-card diagnostics for state, transitions and detection signals. **File-only.** A diagnostic switch kept out of the Settings view; change it in config.json while investigating. |
| `sessionOrder` | Session order | `[]` | Order of sessions within each project in the sidebar and the phone Board, as session ids; a session not listed goes after the listed ones. **File-only.** Set by dragging sessions in the sidebar, or pressing and holding them on the phone Board. |
| `splitBoards` | Boards beside sessions | `[]` | Boards shown beside a session in the sidebar on every device, as session id and board id pairs. **File-only.** Set by opening a board beside a session. |
| `splitShells` | Shells beside sessions | `[]` | Shells shown beside a session in the sidebar on every device, as session id and shell id pairs. **File-only.** Set by dropping a shell onto a session in the sidebar. |
| `operatorTimezone` | Operator timezone | `null` | Timezone that wake times, day boundaries and shown times use; until a dashboard reports one, the machine timezone. **File-only.** Set by the dashboard from the browser timezone each time it connects with a different one. |
| `sessionMemoryReserveMB` | Session memory reserve | `600` | Free memory an automatic session start waits for; 0 starts sessions without checking. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `worktreeDiskReserveGB` | Worktree disk reserve | `15` | Free disk space a new session worktree needs; below it the session is blocked and you are notified. 0 turns the check off. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `packScheduledSessionsMax` | Scheduled pack sessions | `3` | Most sessions that pack launcher schedules keep live at once; a scheduled run past it is skipped. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `shareCommitProvenance` | Share commit provenance | `true` | After Merge pushes the base branch, also push the git notes that let glimmervoid why name the agent and session of a commit on any clone. The notes hold a hashed session id and the agent name, never a task or prompt. Off keeps them on this machine. **File-only.** Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind. |
| `worktree.integrationBranch` | Integration branch | `null` | Base branch for session worktrees. Empty = each repo's default branch. Existing sessions are never retargeted. Applies to new sessions. **File-only.** Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind. |
| `worktree.root` | Worktree root | `""` | Directory that contains session worktrees. Existing worktrees are never relocated. Applies to new sessions. **File-only.** Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind. |
| `worktree.share` | Shared worktree paths | `[".env*",".claude"]` | Local paths copied or linked during worktree preparation. A * matches names at the project root, never one containing production; name such a file in full to share it. Applies to new sessions. **File-only.** Never editable from the dashboard by rule; edit it in config.json. |
| `branchGc.prefixes` | Branch cleanup prefixes | `["glimmervoid/session/","worktree-agent-"]` | Branch prefixes that filter both remote branch cleanup and local worktree cleanup. **File-only.** Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind. |
| `branchGc.dryRun` | Branch cleanup dry run | `false` | Report planned cleanup without deleting remote branches. **File-only.** Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind. |

### Permissions

What agents may do without asking, and what they may never reach.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `skipPermissionsByDefault` | Skip permission prompts by default | `true` | For projects that set no choice of their own. Ignored when the server runs as root, unless it starts with IS_SANDBOX=1. |
| `saneYolo` | Sane YOLO | `true` | Block catastrophic commands and credential reads in every session that supports it. Applies to new sessions. |
| `saneYoloUnreadablePaths` | Unreadable folders | `[]` | Extra files and folders agents may not read. ~ is your home folder. Applies to new sessions. |
| `sandboxAllowedHosts` | Sandbox allowed hosts | `[]` | Extra hosts a sandboxed session may reach, on top of the model, GitHub and package registry hosts. Applies to new sessions. |
| `sandboxWeakerNetworkIsolation` | macOS certificate checks | `false` | Let a sandboxed session ask trustd, the macOS certificate service, to verify TLS. While off, gh and other Go tools fail those checks. Applies to new sessions. |
| `lanes.fetchDomains` | Extra fetch domains | `[]` | Domains background jobs may fetch pages from, beyond GitHub and posthog.com. |

### Vault

Where agents read secrets from, and which projects may read each one.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `vault.manager` | Source | `"age"` | Where agents read the secrets you allow. The Glimmervoid vault keeps them encrypted on this machine; you type each one when an agent first asks. |
| `vault.lookIn` | Look in | `""` | The 1Password vault agents read secrets from, only for the names you allow. |

### GitHub

The account sessions push and open pull requests as, and the key that signs their commits.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `github.readToken` | GitHub read token | `""` | Read-only fine-grained token background jobs use for gh. Pack research agents need it. |

### My pull requests

Keep your own pull requests rebased, and run workflow rules on their events.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `github.teams` | GitHub teams | `[]` | GitHub teams used by workflow rules and pull request queries, as org/team-slug. |
| `github.org` | GitHub organization | `""` | Organization whose open pull requests of yours are tracked. Needed only when no GitHub team is set. |
| `github.autoRebaseMyPrs` | Keep my pull requests rebased | `false` | Rebase your open pull requests when they fall behind their base branch. |
| `workflows.enabled` | Run workflows | `true` | Watch the repositories your rules name and run their actions. |
| `workflows.maxConcurrentSessions` | Concurrent agent sessions | `2` | Most workflow sessions running at once. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `workflows.rules` | Workflow rule definitions | `[]` | The rules My pull requests switches on and off: each names its repositories, one pull request event, its filters and its actions (notify, spawn, label, comment, or deliver to the live worktree session linked to the pull request, with untrusted text fenced and submit defaulting to false; submit: true requires filters.mine: true and non-fork pull requests). A spawn action with writes also checks out that other repository, pushes commits that change only its named folders to one branch per rule, and opens one pull request for it. **File-only.** Rule definitions are written in config.json; My pull requests only switches each rule on or off. |
| `prFlows.sources` | PR flows sources | `[]` | Commands that report review findings for your own pull requests, run without a shell on each new head once you approve the exact command in My PRs. Each entry has id, label, command (an argv array; {prUrl}, {repo}, {number} and {head} expand inside one argument, and GLIMMERVOID_PR_URL, GLIMMERVOID_PR_REPO, GLIMMERVOID_PR_NUMBER and GLIMMERVOID_PR_HEAD are set), timeoutSeconds and optional repos (owner/name; every repository when absent), and prints {"findings": [{"path", "lineStart", "lineEnd", "priority", "body", "url"}], "status": [{"label", "state"}]} JSON. Each id is unique within the list. Check entries with glimmervoid pr-flows check. **File-only.** Commands run on this machine, so they are written in config.json and each one waits for your approval in My PRs. |
| `prFlows.actions` | PR flows actions | `[]` | Commands that act on a review item of your own pull request, shown as a button with their label and named by rules as run:<id>. Each entry has id, label, command and timeoutSeconds like a source, also expands {itemPath} and {itemLine}, gets the item as GLIMMERVOID_ITEM_JSON, waits for your approval in My PRs, and has an id unique within the list. Exit 0 is done and non-zero failed, unless stdout prints {"outcome": "done" \| "started" \| "refused" \| "failed", "message"} JSON. **File-only.** Commands run on this machine, so they are written in config.json and each one waits for your approval in My PRs. |
| `prFlows.prActions` | PR flows PR actions | `[]` | Commands that act on a whole pull request of yours, shown as a button next to Keep mergeable and Merge when ready and run once per click, never by a rule. Each entry has id, label, command and timeoutSeconds like an action, plus optional repos (owner/name; every repository when absent), expands {headRef} and {baseRef} instead of the item placeholders, gets GLIMMERVOID_PR_HEAD_REF, GLIMMERVOID_PR_BASE_REF and the pull request as GLIMMERVOID_PR_JSON, and waits for your approval in My PRs. Exit 0 is done and non-zero failed, unless stdout prints {"outcome": "done" \| "started" \| "refused" \| "failed", "message"} JSON. **File-only.** Commands run on this machine, so they are written in config.json and each one waits for your approval in My PRs. |
| `prFlows.rules` | PR flows rules | `[]` | Ordered rules for review items on your own pull requests; the first match acts with no click and lands in the Handled list, where Undo reopens it. Each matches on sources (source ids, <pack>/<id> for a pack source), authors (GitHub logins of review comment authors), priority, paths, text, scope and repos (owner/name; every repository when absent), and acts with ask, fix-local, dismiss or run:<action id>. **File-only.** Rules are written in config.json; Save as rule in My PRs is the one dashboard writer, and it only appends. |
| `prFlows.repoRules` | PR flows repository rules | `{}` | Deprecated: put repos on each rule in prFlows.rules instead. Rules per repository (owner/name to a list of rules), still checked before prFlows.rules for that repository. **File-only.** A structured value with no dashboard control; edit it in config.json. |

### PostHog

Error monitoring, investigations and traffic-spike alerts.

The PostHog lane only starts when `posthog.host`, `posthog.apiKey`, `telegram.botToken` and `telegram.chatId` are all set: its alerts go to Telegram, so configure the Telegram section first.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `posthog.enabled` | Enable PostHog monitoring | `false` | Watch PostHog error tracking and investigate issues that move. |
| `posthog.host` | Host | `"https://us.posthog.com"` | PostHog cloud or self-hosted URL. |
| `posthog.apiKey` | Personal API key | `""` | Used by investigations to read error details and projects. |
| `posthog.readApiKey` | Watcher read-only API key | `""` | Optional read-only key so the watcher pushes new errors instead of polling. |
| `posthog.projects` | Projects | `"all"` | Project ids to watch, where empty watches all and none watches none. |
| `posthog.trafficSpikeEnabled` | Traffic spike alerts | `true` | Alert when unique users jump above normal. |
| `posthog.autoFix` | Attempt fixes for major issues | `false` | Let an agent fix an issue on a local branch, opening a pull request only after you approve. |
| `posthog.maxConcurrentInvestigations` | Max concurrent investigations | `2` | Most investigations running at once. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `posthog.minUsersToInvestigate` | Min users to investigate | `1` | Fewest affected users before a new issue is investigated. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `posthog.repoPath` | Repository path | `""` | Absolute path of the local checkout investigations read and fixes branch from, for every project the project map does not name. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `posthog.projectMap` | Project map | `{}` | PostHog project id to a label: the name shown for that project, and, when it is an absolute path to a checkout, the repository its issues are investigated in. **File-only.** A structured value with no dashboard control; edit it in config.json. |

### Usage

Token accounting and estimated-cost budgets.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `usage.enabled` | Track token usage | `true` | Read local agent transcripts for the Usage tab and session cards. |
| `usage.budget.dailyUsd` | Daily budget | `null` | Estimated daily spend to track in Usage and pause at, or none at zero. |
| `usage.budget.monthlyUsd` | Monthly budget | `null` | Estimated monthly spend to track in Usage and pause at, or none at zero. |
| `usage.budget.pauseAtLimit` | Pause at budget | `false` | At 100% of a budget, snooze live sessions and hold agent spawns and wakes until the day or month rolls over. |
| `usage.retainDays` | Retain transcript detail | `90` | How long detailed usage is kept. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `usage.extraProjectsDirs` | Extra transcript folders | `[]` | Absolute paths of additional Claude projects folders the usage scan reads. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |

### System

The Glimmervoid server on this machine, and the devices that reach it.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `packs` | Packs | `[]` | More pack directories to load besides every directory under ~/.glimmervoid/packs/. A pack is a pack.json (name, version, description, requires, and sections such as prFlows with prActions, sources, actions, rules and a repos default for them) plus the files it uses, shared by copying the directory; its commands can use {packDir}, its ids show as <pack>/<id>, and it waits for one approval in the Packs tab that any edit to a file in it asks again. **File-only.** A pack can run commands on this machine, so its directory is written in config.json and the pack waits for your approval. |

### Updates

The running version and the newest one.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `checkForUpdates` | Check for updates automatically | `true` | Check for a newer version at launch and every 15 minutes. |

### Privacy

What Glimmervoid sends about itself.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `telemetry.enabled` | Send usage data | `true` | Sent under a random install id, never with prompts, paths, notice text or terminal output, and never sold. GLIMMERVOID_TELEMETRY=0, DO_NOT_TRACK=1 or CI=true also turn it off. |

### Detection and sessions

Config-file-only detection, timing and process settings.

| Key | Setting | Default | Notes |
|-----|---------|---------|-------|
| `agentRules.rules` | Rules for every session | `[]` | Rules every agent session receives with its Glimmervoid tools, whichever agent runs it, one string per rule, up to 40. Sessions started after a change read it. Applies to new sessions. **File-only.** A structured value with no dashboard control; edit it in config.json. |
| `reactions.reactions` | Reactions | `[]` | Up to 20 reactions, each {id, on, project?, action, text?}: on session-failed, session-done, needs-attention or commits-landed, action notify raises a note on the session card and wake types text into the session once idle. **File-only.** A structured value with no dashboard control; edit it in config.json. |
| `reactions.cooldownMinutes` | Reaction cooldown | `10` | How long one reaction waits before reacting to the same session again. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |
| `port` | Local port | `3000` | Port used by the local dashboard listener. Needs a server restart. **File-only.** Never editable from the dashboard by rule; edit it in config.json. |
| `taskTitle.refiner.enabled` | Refine task titles | `true` | Keep session card titles useful when prompts change topic by asking a model for a short title. **File-only.** A tuning knob kept out of the Settings view; the default suits almost every install. |

## Keys outside the Settings view

Edit these in `config.json` unless the note names another dashboard surface.

| Key | Default | Notes |
|-----|---------|-------|
| `guardrails` |  | Retired and ignored: a leftover block logs one line at startup. `guardrails.unreadablePaths` moved to `saneYoloUnreadablePaths`. `sessionSandbox` sandboxes sessions instead. |
| `verification` |  | File-only. Checks each session runs in its worktree at turn end, keyed by repository path: `{ "repos": { "<repo path>": { "checks": [{ "id": "test", "command": "npm test" }], "timeoutSeconds": 300, "gate": { "enabled": true, "required": ["test"] } } } }`. A command is a plain program and arguments, never run through a shell; one with shell syntax is skipped. The Changes panel shows each check with its output tail. With `gate.enabled`, `glimmervoid push` and a session finish refuse to merge while the worktree has uncommitted changes, and until every required check (all checks when `required` is unset) passed on the current commit, running them first when that commit or the checks changed since the last passing run; an invalid entry refuses every merge in that repository. Checks run with a minimal environment, and do not run at all while `sessionSandbox` is on, because they would run agent-edited code outside the sandbox. |
| `sessionSandbox` |  | File-only, default off, Linux and macOS. On, every session started from a project starts inside an OS sandbox (`@anthropic-ai/sandbox-runtime` on Linux, a generated Seatbelt profile under `/usr/bin/sandbox-exec` on macOS) that keeps the Glimmervoid home, the vault and the box's credentials out of the agent's reach and limits network access to the model, GitHub and package registry hosts, while the agent keeps its own repos and logins. Lane sessions (Radar, pack workers, task titles) still run outside it. On macOS the session reaches only the agent endpoint port on loopback, never the dashboard, and cannot listen on a TCP port. The server refuses to start with it on any other platform, and on Linux a session start is refused when `socat` is not on `PATH`. |
| `agentAccounts` |  | Added agent accounts, each with `id`, `agent`, `label` and `folder` (the signed-in agent home that account runs from). A Claude Code account folder keeps its own login, `.claude.json` and org policy files, and links everything else to the real `~/.claude`; its `mcpServers` are copied from the real `.claude.json` at each spawn. |
| `agentAccountDefaults` |  | The account Add session preselects for a new session of each agent, keyed by agent id, for example `{ "claude-code": "claude-a1b2c3" }`. Unset, or naming an account that no longer exists, a new session runs on the machine's own login. Set it with Make default in Settings > Accounts. A session from Quick session keeps its source session's account; sessions opened from an issue or a pull request run on the machine's own login. |
| `agentLocalAccountLabels` |  | Custom display names for each agent's built-in local login, keyed by agent id, for example `{ "claude-code": "Personal" }`. Unset, that row shows `Local login`. Set it with Rename in Settings > Accounts. |
| `laneAccounts` |  | The Claude Code account each lane runs under, keyed by lane (`radar`, `packs`, `task-title`): an `agentAccounts` id, or `null` for the machine's own login. A lane left out runs under the Claude Code entry of `agentAccountDefaults`. Lanes running another agent always use the machine's own login. Set it in Settings > Accounts. |
| `machines` |  | Machines this one is linked to, added with `glimmervoid machine add`, or by the other machine when it links this one and gets linked back. Each entry has `id`, `name`, `url` (its remote address), and the power fields, all `null` until you set them: `wakeCommand` and `sleepCommand` (a program and its arguments as a list, never run through a shell), `wakeDeadlineSeconds` (required with a `wakeCommand`) and `idleSleepMinutes` (needs a `sleepCommand`). Both commands run on this machine, for example `"wakeCommand": ["ssh", "pi", "wakeonlan", "aa:bb:cc:dd:ee:ff"]` and `"sleepCommand": ["ssh", "desk", "sudo", "systemctl", "suspend"]`; their output is not kept and their arguments are never logged or shown. Work sent to a machine that is not connected runs its `wakeCommand` once and waits up to `wakeDeadlineSeconds`, at most 240, for it to link. A machine with no working or waiting session, no session a parent started that is still open, and no open view for `idleSleepMinutes` gets its `sleepCommand`, which may take up to 60 seconds, and is woken in time for the next scheduled wake of a session there; without a `wakeCommand` it stays on while such a wake is set. When a sleep fails or the machine stays on, its line under Machines says why and Glimmervoid tries again after the next idle time. A hand edit applies without a restart, and deleting an entry while Glimmervoid runs also deletes its stored pairing. |
| `hooks` |  | Operator-defined hooks per project, managed from the dashboard Hooks panel. |
| `remote` | `{"port":null,"publicHost":"","allowedOrigins":[]}` | Remote listener, always on and answering paired devices only: `port` (a free port the system picks when unset, published in `~/.glimmervoid/remote-listener/<local port>.port`; must differ from the local port), `publicHost`, `allowedOrigins` and `ownerLogin` (when set, only that Tailscale login is answered; trustworthy only when the remote port is reached solely through HTTP-mode `tailscale serve`, since any other proxy, or `tailscale serve --tcp` or `--tls-terminated-tcp`, lets a client send its own `Tailscale-User-Login`), `trustTailscaleLogin` (needs `ownerLogin`; when true, a page opened by that login is paired automatically, but only while `tailscale serve status` shows an HTTP-mode handler proxying to the remote port, no TCP forward to it, and the listener bound to loopback, checked again before each pairing; needs the `tailscale` command on PATH; a revoked device still signed in to that login pairs again, so remove it from the tailnet instead). The server starts its own doorman, which hosts its watcher, on this machine and keeps it in `~/.glimmervoid/doorman/<port>/`. Needs a server restart. See [Remote access](../README.md#remote-access). |
| `watchBridge` | `{"enabled":false,"port":8765,"bindHost":"0.0.0.0","token":""}` | File-only, default off. Dedicated opt-in LAN HTTP listener for ESP32 watch status polling (`GET /watch/status`) and voice replies (`POST /watch/voice`), authenticated by `X-Watch-Token`: `enabled` (default `false`), `port` (default `8765`, must differ from local and remote ports), `bindHost` (default `0.0.0.0`), and `token` (minimum 16 characters, or set `GLIMMERVOID_WATCH_BRIDGE_TOKEN`). Never serves dashboard, control, or terminal routes. Needs a server restart. |
| `projects` | `[]` | Projects shown in the dashboard, added from the Add Session dialog. Each entry has `path` (required), optional `name`, `repos` (two or more member repositories for a workspace session), `baseBranch` (the branch sessions of this project start from and merge back into, set by a Radar fix session), `agent` (an agent id: `claude-code`, `codex`, `antigravity`, `shell`, or an agent a pack adds), `accountId` (the `agentAccounts` entry the session runs under; unset, the machine's own login) and `codexBypassHookTrust` (file-only, default off). |

## Environment variables

Rows marked internal are set by Glimmervoid itself for its child processes; they are listed so nothing it reads is undocumented.

| Variable | Audience | Effect |
|----------|----------|--------|
| `GLIMMERVOID_HOME` | operator | Directory holding `config.json` and all machine state (pairings, recordings). Defaults to `~/.glimmervoid`. |
| `GLIMMERVOID_CONFIG` | operator | Path to the config file, winning over `GLIMMERVOID_HOME`. The file must exist or the server exits with `Config file not found`. `--config <path>` sets it. |
| `GLIMMERVOID_PORT` | operator | Local dashboard port, overriding `port` in `config.json`. `--port <number>` sets it. |
| `GLIMMERVOID_PYROSCOPE_URL` | operator | A Pyroscope server URL, such as `http://127.0.0.1:4040`. When set, the server streams its CPU, wall and heap profiles there as service `glimmervoid`; unset, the profiler is never loaded. It needs a source checkout or a binary built with `node scripts/build.mjs --binary --profiling`; any other build logs one line and starts without it. Sessions never inherit it. `harness/profiling/setup-pyroscope.sh` sets up a local one. |
| `GLIMMERVOID_HOST` | operator | Bind address for both listeners. Defaults to `127.0.0.1`; any non-loopback value is refused unless `GLIMMERVOID_INSECURE_BIND=1`. |
| `GLIMMERVOID_INSECURE_BIND` | operator | Set to `1` to allow a non-loopback `GLIMMERVOID_HOST`. The local listener has no authentication, so this exposes full control of the machine to anyone who can reach the port. |
| `GLIMMERVOID_HEADLESS` | operator | Set to `1` to serve no dashboard files, for a machine you only use through the Glimmervoid it is linked to. Linking, its sessions and the pages its agents show keep working; a browser gets one line of text. The remote setup session writes it into the service unit of a machine it sets up. |
| `GLIMMERVOID_ALLOW_SHARED_HOME` | operator | Set to `1` to let a second Glimmervoid backend share a `GLIMMERVOID_HOME` already held by a live server (for example running a dev server beside an installed server). Spawned sessions, lanes, and pack commands never inherit it. |
| `GLIMMERVOID_SUPERVISOR` | operator | Set to `launchd` in a launchd job that keeps Glimmervoid alive, so Restart exits with code 75 for launchd to start it again instead of starting its own replacement. A systemd unit needs nothing: its `INVOCATION_ID` does the same. |
| `GLIMMERVOID_POSTHOG_API_KEY` | operator | Supplies `posthog.apiKey`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it. |
| `GLIMMERVOID_TELEGRAM_BOT_TOKEN` | operator | Supplies `telegram.botToken`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it. |
| `GLIMMERVOID_SLACK_WEBHOOK_URL` | operator | Supplies `slack.webhookUrl`, overriding the stored value. It is stripped from every write, so a dashboard save never persists it. |
| `GLIMMERVOID_POSTHOG_READ_API_KEY` | operator | Supplies `posthog.readApiKey`, the read-only PostHog key the watcher uses, overriding the stored value. It is stripped from every write, so a dashboard save never persists it. |
| `GLIMMERVOID_GITHUB_READ_TOKEN` | operator | Supplies `github.readToken`, the read-only GitHub token lanes use for gh, overriding the stored value. It is stripped from every write, so a dashboard save never persists it. |
| `GLIMMERVOID_WATCH_BRIDGE_TOKEN` | operator | Supplies `watchBridge.token` (minimum 16 characters) for the optional LAN watch listener, overriding the stored value. It is stripped from every write and settings export, and scrubbed from spawned session environments. |
| `GLIMMERVOID_TELEMETRY` | operator | Set to `0` to turn off usage and error telemetry (error type, error code and scrubbed stack frames, never messages or paths) whatever `telemetry.enabled` says. `DO_NOT_TRACK=1` and `CI=true` turn it off too. |
| `GLIMMERVOID_HANG_WATCHDOG` | operator | Set to `0` to turn off the server event-loop hang watchdog worker. Defaults to on outside test runs and active debugger sessions. |
| `GLIMMERVOID_TELEMETRY_PROJECT_TOKEN` | internal | Sends telemetry to another PostHog project instead of the Glimmervoid one, so end-to-end checks of a development build stay out of real usage data. Not an operator setting. |
| `GLIMMERVOID_DEBUG_SPAWN` | operator | Any non-empty value logs which executable each agent command resolved to at spawn. |
| `GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS` | internal | Set by the test harness once it strips agents from PATH; a server that sees it keeps that PATH instead of adding the login shell PATH and the usual install folders at boot, so a test server never reaches the operator's real agents. Not an operator setting. |
| `GLIMMERVOID_GITHUB_API_BASE` | internal | Points GitHub probes at a fake GitHub API for the end-to-end runs. Honored only on a loopback address; any other value is ignored with one warning. Not an operator setting. |
| `GLIMMERVOID_POSTHOG_INGEST_HOST` | internal | Sends telemetry to a fake PostHog ingest for the end-to-end runs. Honored only on a loopback address; any other value is ignored with one warning. Not an operator setting. |
| `GLIMMERVOID_SANE_YOLO_PATH` | internal | Names the Sane YOLO binary only in supervised sessions, so an installed hook stays inert outside Glimmervoid. Not an operator setting. |
| `GLIMMERVOID_PACK_HOOK_FILES` | internal | Set by Glimmervoid in each session environment when an approved pack carries hooks; lists the hook files the hook tool relay runs before a tool call. Not an operator setting. |
| `GLIMMERVOID_HOOK_URL` | internal | Set by Glimmervoid in each session environment as the hook relay target. Not an operator setting. |
| `GLIMMERVOID_AGENT_URL` | internal | Set by Glimmervoid in each session environment; `glimmervoid push`, `spawn`, `attention` and `sessions` read it. Not an operator setting. |
| `GLIMMERVOID_MCP_TOKEN` | internal | Set by Glimmervoid in each supervised session environment as the bearer credential for the local Glimmervoid MCP endpoint. Not an operator setting. |
| `GLIMMERVOID_PR_ACTION_REPORT_URL` | internal | Set by Glimmervoid in the environment of each `prFlows.prActions` run; `glimmervoid pr-action report` posts the run outcome there. Not an operator setting. |
| `GLIMMERVOID_PR_ACTION_TOKEN` | internal | The per-run token `glimmervoid pr-action report` sends with a report; it stops working once the run has a final outcome. Not an operator setting. |
| `GLIMMERVOID_SIGN_URL` | internal | Set by Glimmervoid in each operator session environment; `glimmervoid ssh-sign`, which git runs to sign a commit, posts there so the server signs with the operator's forwarded ssh agent. Not an operator setting. |
| `GLIMMERVOID_GIT_CREDENTIAL_URL` | internal | Set by Glimmervoid in each operator session environment when no git credential helper already covers github.com; `glimmervoid git-credential`, which git runs as that helper, posts there so the server answers with the connected GitHub user token. Not an operator setting. |
| `GLIMMERVOID_HANDOFF_FROM_PID` | internal | Set by Glimmervoid on a replacement server during an unsupervised restart handoff so it waits briefly for that predecessor PID to release the home lock. Not an operator setting. |

## Telemetry

Glimmervoid sends usage and error events to its own PostHog project, under a random install id kept in `telemetry.json` in the Glimmervoid home (`~/.glimmervoid`, or `$GLIMMERVOID_HOME`). That id gets a PostHog person profile, which `app_started` and `app_active` fill with the first version, platform and install flavor seen. It never sends a hash of an account id or anything read from the login of another tool: GitHub is reported only as how it is reached. Profiles are never merged, so Delete my data erases only this install. It never sends an email, a name, a token, a path on your machine, a repository, branch, session, prompt, notice text, error message from Glimmervoid or an agent, or terminal output, and stack frames are cut to the package or URL path. The data is used only to improve Glimmervoid: never sold, never used for marketing or sales. A crash is kept in `telemetry-pending-crash.json` beside it until the next start sends it, or deletes it unsent when telemetry is off. It prints a notice once on first start. Turn it off with `telemetry.enabled`, `GLIMMERVOID_TELEMETRY=0`, `DO_NOT_TRACK=1` or `CI=true`.

At start and once a day it also asks PostHog for the `telemetry-enabled` flag for its install id. It also checks when telemetry is turned back on. Once that flag comes back disabled it sends nothing, across restarts too, until a later check returns it enabled; a failed check or a missing flag changes nothing. The maintainers stop all sending by setting the flag's rollout to 0%; deactivating or deleting the flag does not stop installs, because PostHog then leaves it out of the answer. That request is skipped whenever telemetry is off.

Every event also carries `app_version`, `os_platform`, `node_major`, `install_flavor`, `is_dev_install`, where `is_dev_install` is true for a git clone, a source checkout or a Glimmervoid home other than `~/.glimmervoid`, plus `$release_id` on a published build linked to its PostHog release.

| Event | Properties | When |
|-------|------------|------|
| `app_started` | `is_first_start`, `$unset`, `$set_once`, `github_source`, `agent_account_count`, `agents_with_accounts`, `telegram_configured`, `pack_count`, `session_sandbox` | The server started listening, and whether this is the first start, with no Glimmervoid config file yet. Also sets the person properties: the first version, platform and install flavor seen. Also carries the setup: how GitHub is reached (gh, a connection made in Settings, or neither), how many agent accounts were added beyond the login each agent already has and for which kinds of agent, whether Telegram is set up, how many packs are listed and whether the session sandbox is on. Never a login, account name or path. |
| `app_active` | `active_session_count`, `watcher_probe_count`, `watcher_covered_probe_count`, `watcher_nudge_count`, `max_loop_lag_p99_ms`, `$unset`, `$set_once`, `github_source`, `agent_account_count`, `agents_with_accounts`, `telegram_configured`, `pack_count`, `session_sandbox` | Once a day while the server runs, with how many sessions are live, how many probes the watcher was handed and how many of them it covers, how many watcher nudges arrived since the last one, and the worst one-minute event loop delay (99th percentile, in milliseconds) the server saw since the last one, and the same person properties and setup as app_started. |
| `session_started` | `adapter` | A session spawned, with which kind of agent (any custom agent counts as `custom`). |
| `session_ended` | `adapter`, `exit_kind`, `duration_seconds` | A session ended: how it exited, or that it was removed, replaced by a settings change or stopped with the server, and how long it ran, in whole seconds. |
| `$exception` | `$exception_list`, `$exception_level` | An error in the server or the dashboard: its type, an error code when it has one, and stack frames with file paths cut to the package or URL path. Never the error message. Each distinct error is sent once per run, and a crash is sent on the next start. |
| `$ai_generation` | `$ai_trace_id`, `$ai_provider`, `$ai_model`, `$ai_input_tokens`, `$ai_output_tokens`, `$ai_cache_read_input_tokens`, `$ai_cache_creation_input_tokens`, `$ai_total_cost_usd`, `agent_adapter` | Per agent session and model, at most once an hour while usage arrives and once more when the server stops: token counts, the model name and estimated cost added up from the usage scans since the last one, under a one-way hash of the session. Usage already older than 24 hours when scanned is left out. A model name outside the shipped pricing table is sent as unknown. No prompts or output. |
| `command_hint_shown` | `command`, `adapter` | An agent was handed a one-time line naming a Glimmervoid command when its tool call made the command fit, with which command and which kind of agent. Never the tool call. |
| `command_hint_followed` | `command`, `adapter` | An agent ran a Glimmervoid command it had been handed a one-time line about earlier in the same conversation, with which command and which kind of agent. |
| `agent_command_used` | `command`, `adapter` | An agent ran a Glimmervoid command for the first time in its conversation, over the glimmervoid CLI or the MCP tools, with which command from a fixed list and which kind of agent. Sent once per command per conversation. Never the arguments or the reply. |
| `view_shown` | `view` | A dashboard tab opened, on desktop or phone, with which tab. Sent on every open. |
| `operator_action` | `surface`, `action` | An action taken in the Usage, Radar or Reviews tab, the first-run checklist or the GitHub star request, or a press of a button in the key row above the phone keyboard: which surface and which action or button, from a fixed list. A held arrow counts once. Never anything typed on the keyboard, and never which repository, pull request, issue or session it was taken on. |
| `onboarding_step` | `step`, `state` | The first-run checklist moved a step to current or done, with which step. Sent once per change while the page is open. |
| `notice_shown` | `notice`, `tone`, `source`, `kind` | A notice the dashboard showed under its header: which notice (an error or warning, an available update, old reports left in a repository, or the telemetry notice; never a tip such as the GitHub star request or a Your day tip), whether it was an error or a warning, which part of the dashboard raised it and, for a dependency install warning, the failure kind: tool-missing, failed or timed-out. Never the notice text. Each distinct notice is sent once per page load. |
| `dashboard_reconnected` | `trigger`, `ms_to_connected`, `handshake_ms`, `handshake_attempts`, `origin_kind`, `hidden_ms` | The dashboard got its connection back 2 seconds or longer after losing or replacing it: what started it (a long hide, a resume, a frozen page, a late or missed heartbeat, a slow handshake or a closed connection), how long until connected, how long the handshake that won took and how many it took, whether the dashboard is on this machine, a tailnet or another host, and how long the tab was hidden. Never the host name or URL. |
| `board_opened` | `total_ms`, `tile_count`, `saved_layout_hit`, `slowest_step`, `slowest_step_ms`, `heap_mb` | The server opened a whiteboard for the dashboard: how long it took in all, how many tiles it sent, whether a saved layout let it skip laying the board out, which step was slowest and how long that took, and the server memory in use. Never the board, its id or its contents. |
| `radar_investigation_finished` | `verdict`, `mode`, `error_reason` | A Radar investigation or fix run finished, with its verdict and mode, plus a reason from a fixed list when it ended in ERROR. Never the summary text. |
| `radar_fix_handoff_failed` | `step` | Committing or checking a Radar fix branch failed, with which step failed. Never the branch or the error text. |
| `data_deletion_requested` | none | Delete my data was confirmed in Settings > System, with no properties. Sent under the old install id even when telemetry is off, unless the maintainers stopped all sending, and then the install id is replaced. PostHog deletes the person and every event under that id on receipt. |
| `watcher_probe_failing` | `lane`, `failure_kind` | A watcher probe started failing: which lane, and a failure kind from a fixed list. Each lane and failure kind is sent once a day. Never the URL, repository, token or error text. |
| `vault_secret_answered` | `delivered_count`, `pending_count`, `denied_count`, `no_source_count`, `failed_count` | An agent asked for secrets by name and got its answer: how many names came back delivered, pending, denied, no source chosen or failed. Never the names, values or project. |
| `background_work_outlived_limit` | `adapter`, `kind`, `minutes_past_limit` | A subagent or background shell finished after the 30 or 60 minute limit past which Glimmervoid stops counting it as working, with which kind of agent, which kind of work and how many whole minutes past the limit. Never the task or its output. |
| `dependency_install_failed` | `tool`, `tool_major`, `cause` | Installing a new worktree's dependencies failed in one folder: which tool (npm or pnpm), its major version when Glimmervoid could read it, and the cause, one of tool-missing, timed-out, refused-argument, trust-downgrade, outdated-lockfile, unreadable-lockfile, registry-refused (the registry answered 4xx, such as a missing package or refused login), network or other. Never the folder, the repository, package names or the install output. |
| `update_download_finished` | `target_version`, `outcome`, `failure_kind`, `duration_ms`, `attempt`, `replaced_waiting`, `kept_waiting` | Downloading a Glimmervoid update ended: the release, whether it became ready, a failure kind from a fixed list, how long it took, which attempt this server run made at that release, and whether it replaced, or left in place, an earlier update waiting for a restart. Never the error text, paths or branches. |
| `update_install_finished` | `target_version`, `outcome`, `failure_kind`, `ready_seconds` | On the first start after a restart that installed a downloaded Glimmervoid update: the release, whether it is now running, a failure kind from a fixed list, and how many whole seconds it was ready before the restart. Never the error text, paths or branches. |
| `server_event_loop_stall` | `tier`, `duration_ms`, `recovered`, `blocking_call`, `top_frame_function`, `top_frame_file`, `top_frame_line`, `frames` | The server watchdog detected a main-thread event-loop stall or hang (either when it recovered, or on the next start if the server froze without recovering): the tier (stall or hang), how long main was unresponsive in milliseconds, whether it recovered, the blocking sync fs or subprocess API name when one was active, and JavaScript stack frames with file paths cut to package-relative or node: paths. Never file paths, command arguments, or prompts. |

## Browser preferences

Stored in each browser, not in `config.json`, so every device keeps its own. Change them in Settings.

| Setting | Default | Notes |
|---------|---------|-------|
| Theme | `"glimmer"` | Color scheme for the dashboard. |
| Interface sounds | `true` | Play quiet clicks as you press keys and flip switches. |
| Swipe arrow pad on phone | `false` | Swap the phone arrow keys for one pad you swipe on. |
| Lite performance mode | `false` | Pause Nox and flying animals and reduce dashboard animations to save CPU and GPU power. |
| Flying animals | `false` | Show animated animals flying across the dashboard. |
| Nox companion | `false` | Show Nox, a 3D raven perched beside the logo who reacts to your sessions on desktop. |
| Alert sounds | `true` | Play a sound when a session needs you. |
| Alert sound | `"chime"` | Played when a session needs you, fails or finishes. Add your own files to ~/.glimmervoid/sounds/. |
| Desktop notifications | `true` | Notify you when a session needs you and the dashboard is in the background. |
| Push notifications on this device | `false` | Notify this device when a session has waited five minutes for you, even with the dashboard closed. |
| Jump to the next session needing you | `"KeyJ"` | Key held with Cmd on a Mac, or Alt elsewhere, to jump to the next session that needs you. |
| Camera gestures | `false` | Raise an open palm to start; Help lists every sign. Video never leaves this browser. |
| Camera | `""` | The browser default is used when the one you choose is not connected. |
| Camera debug view | `false` | Show what the camera sees and which sign it reads. |
