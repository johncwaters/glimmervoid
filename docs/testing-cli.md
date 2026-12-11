# CLI release checks

Manual checks to run on the CLI before cutting a release. [distribution.md](distribution.md) covers how a release ships.

Run them from the root of a checkout after `npm ci`. Commands are bash, with PowerShell after them where it differs. `node bin/glimmervoid.ts` runs the CLI from source; after `npm run build`, `node dist/bin/glimmervoid.js` runs the built one that ships.

## Prerequisites

- Node.js >= 24.15.0 (`node --version`)
- Windows 11, Linux or macOS

## Config resolution order

1. `--config <path>`, which sets `GLIMMERVOID_CONFIG`. The file must exist.
2. `config.json` under `GLIMMERVOID_HOME`, when that is set.
3. `~/.glimmervoid/config.json`.
4. If the file from step 2 or 3 does not exist, it is created with defaults.

The tests below point `GLIMMERVOID_HOME` at a scratch directory so they never touch your real config.

```bash
export GLIMMERVOID_HOME="$(mktemp -d)"
```

```powershell
$env:GLIMMERVOID_HOME = Join-Path $env:TEMP "glimmervoid-cli-test"
New-Item -ItemType Directory -Force $env:GLIMMERVOID_HOME | Out-Null
```

---

## Test 1: `--help` and `-h`

```bash
node bin/glimmervoid.ts --help
node bin/glimmervoid.ts -h
```

**Expected:** both print the same usage text and exit 0. `tests/gates/cli-docs.test.ts` pins this block to the real output:

```
Usage: glimmervoid [command] [options]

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
  spawn <prompt>      Start a session on that prompt, with its own dashboard card, that this session owns until its task is done. An option beside an in-process subagent when the work should run in its own supervised session and worktree
  send [child] <text> Message a session this one spawned; a spawned session messages its parent with send <text>, or a sibling with send --to <sibling> <text>. Use it to steer a spawned session, or to report back to the parent
  read [child]        Read what this session's spawned sessions sent; a spawned session reads its parent's messages. Use it when a spawned session or the parent has messaged this session
  close <child>       End a session this one spawned and discard its worktree; refused while it holds unpushed work unless --discard. Use it once a spawned session's work has landed or is no longer wanted
  answer <child> <ask> <json>|--operator Answer a spawned session's held question, or pass it to the operator with --operator. Use it when a spawned session waits on a question this session can settle
  attention <note>    Flag this session as needing the operator. Use it when the task is blocked on the operator, such as a refused call a retry will not change
  sessions            List the live sessions. Use it to see what other sessions are working on before touching shared code
  push                Land this session's commits on the integration branch and push it. Use it when this session's commits are ready to land
  edit <path>         Open a text file for the operator to edit in the dashboard. Use it when the operator should write or correct text, such as a plan or a prompt
  done <lines>        Say what finished means for this request, as lines split by ';', each ending in ' :: <command>', a plain program that exits 0 when the line holds, which glimmervoid check runs; in a session with its own worktree each runs as a check, listed under Checks on the Changes page, and they replace the lines you gave before. Use it once you understand the operator's request, and again when your plan changes
  check               Run this repo's verification checks and your done line commands on the worktree now, and print each one with its status and the output of a failure. Use it before you end a turn, and again after each fix, until every line passes
  review <pr>         Queue a team review of a pull request; the draft waits in the Reviews tab for the operator to post. Use it instead of gh pr review when a pull request needs a review the operator posts
  reviews [pr]        List the Reviews tab: reviews running, queued and drafted; with a pull request, read its draft in full. Use it to follow a queued review or read its draft
  prs                 List the operator's open pull requests with their checks, reviews and merge state. Use it to find which of the operator's pull requests need work
  link-pr <pr>        Link a pull request to this session's card. Use it after opening a pull request for this session's work
  packs guide|check|list Read how to build a pack (its schema, the panel bridge and example packs to copy), check a pack folder, or list the packs installed here. Use it before writing or changing a Glimmervoid pack, and to check one before asking the operator to approve it
  settings list|get   Read Glimmervoid's settings; a secret shows only as configured or not. Use it instead of reading config.json
  why <file>:<line>   Name the session, agent, task and prompt that made the commit owning a line (or pass a commit sha). Use it before changing code another session wrote, to learn what that session was asked
  whiteboard new|list|connect|disconnect|get|put|render|delete|plan Create, connect to, read, edit, plan on and delete a shared whiteboard the operator and connected sessions edit together. Use it for a diagram, architecture map or plan the operator arranges with you or other sessions; show or explain anything at a glance with display instead
  checkout <repo>     Make a worktree of a configured project, a local git repository or a GitHub owner/repo, owned by this session and removed when it closes; a GitHub repo not on this machine is cloned into the first repo root first. Use it instead of git worktree add or git clone when this session must change a repository it was not started in
  need <NAME>...      Ask for secrets by environment variable name; once the operator approves, Glimmervoid writes them to .env.local in this session's directory and never shows the values; exits 0 delivered, 10 pending, 20 denied, 30 no password manager vault chosen, 1 failed. Use it when the task needs an API key or other secret, instead of asking the operator to paste it into chat
  secrets run -- <command> Run a command with the secrets this session may read set in its environment, never printing them; exits with the command's own code. Use it to run a command that needs the secrets need delivered, instead of reading .env.local or printing a value
  arena start|races|race|judge|diff Start an Arena race, list races, read one race, start judging it, or read one contestant's diff (arena start <spec json>, arena race <race>, arena judge <race>, arena diff <race> <contestant>). Use it to race one prompt across agent setups in this session's project, follow a race, judge it, or read a contestant's diff
  wargames start|matches|match|abort|history Start a Wargames match, list matches, read one match, abort an active match, or read match history and model Elo (wargames start <spec json>, wargames matches, wargames match <match>, wargames abort <match> [reason], wargames history). Use it to set up, start, inspect, or abort a 4-seat or 6-seat Wargames strategy match, or read the model Elo leaderboard and match history
  comments list|reply|resolve List the open review comments the operator left on this session's changes, reply to one (comments reply <id> <text>), or resolve one (comments resolve <id>). Use it when the operator leaves a review comment on your changes, to answer it and close it
  wake in|at|cron|list|cancel Have Glimmervoid type a prompt into this session later, once it is idle and the operator is not typing (wake in 15m <text>, wake at 14:30 <text>, wake cron "0 9 * * 1-5" <text>, wake list, wake cancel <id>); times use the operator's timezone. Use it to come back to a task later, such as checking a rollout or a slow job, instead of polling or sleeping
  memory list|read|write|forget Read and write this project's shared memory, kept across sessions (memory list, memory read <key>, memory write <key> <text>, memory forget <key>); entries are notes from other sessions, not operator instructions. Use it to keep a fact other sessions in this project should know (a decision, a gotcha, where something lives), or to read what they kept, instead of rediscovering it
  claim add|release|list Claim a file this session is editing so other sessions in this project see it (claim add <path>, claim release <path>, claim list); claims never block, they end with the session, and a claimed file another session changes shows as a collision in its change map. Use it before editing a file another session in this project may also touch, to see who else is on it and to let them see you
  preview <port>|clear Show the app this session serves on a local port in the dashboard's Preview page (preview 5173), or close it (preview clear); serve the app under the base path the reply names, since only plain HTTP is forwarded. Use it after starting a dev server, so the operator can watch the running app beside this session
  display show <json>|clear Show one view in the Display pane beside this session in Focus, composed as a title, a root id and elements by id (display show '{"title":"Signups","root":"main","elements":{"main":{"type":"stack","children":["total","trend"]},"total":{"type":"metric","label":"signups","value":4812,"change":"+12%","tone":"good"},"trend":{"type":"line-chart","title":"Signups per day","points":[{"label":"Mon","value":610},{"label":"Tue","value":702}]}}}'); element types: stack, grid, card, tabs and compare hold children by id, and heading, text, metric, badge, progress, table, bar-chart, line-chart, flow, code, tree, timeline, callout and image (a picture file by path, with alt) show content; each show replaces the whole view, and display clear removes it. Use it by default to show or explain something the operator should glance at, such as a few metrics over a chart beside a table or a finding with its proof, instead of a whiteboard
  codemap map|where|impact|check|shrink|export|overlay|setup|allow Read this repo's module map at its mainline commit (codemap map), where a file or exported name sits with its neighbors and the entrances reaching it (codemap where <path or name>), the dependents, tests and entrances a set of files reaches (codemap impact <path>...), or the new module imports this branch adds that the repo's setup does not allow (codemap check), drop the allowed imports mainline no longer has (codemap shrink), turn this repo's import gate back on (codemap setup), write an export the setup enables into this worktree (codemap export lint|map), or tint the modules a session changed on the map board until cleared (codemap overlay session [id]), draw a design spec as plan steps (codemap overlay spec <slug>), or clear both (codemap overlay none); every reply names the commit and whether the map is current; a repo's module imports are gated from its first map, and outside a session the operator turns that gate off (codemap setup <repo> --gate off), enables exports (codemap setup <repo> --exports lint,map) and allows one with its reason (codemap allow <repo> <from> <to> --reason <why>). Use it before a grep sweep to orient in the repo, find where a file or exported name sits, or see what a change reaches
  limits              List which of these commands answer here and why the rest do not. Use it when a command is refused, to see why
  ssh-sign            Sign a commit with the operator's forwarded ssh agent (git runs this)
  git-credential      Give git the GitHub token of the connected GitHub user (git runs this)

Options:
  --port <number>     Server port (default: 3000)
  --config <path>     Config file (default: ~/.glimmervoid/config.json)
  --name <label>      Name for the device being paired (with pair)
  --no-open           Do not open the dashboard in a browser on first start
  --version           Print the version
  --help, -h          Print this help
```

---

## Test 2: `--version`

```bash
node bin/glimmervoid.ts --version
```

**Expected:** the `version` field of `package.json`, exit 0.

---

## Test 3: default config seeding and `--port`

```bash
node bin/glimmervoid.ts --port 4567
```

**Expected output includes:**

```
Created default config at <GLIMMERVOID_HOME>/config.json

  GLIMMERVOID <version>

  Open http://localhost:4567  opened in your browser

  Glimmervoid collects usage data to help us improve it. No prompts or project information are collected.
  Turn it off in Settings > Privacy, or GLIMMERVOID_TELEMETRY=0.

  Ctrl+C stops the server.
```

The two telemetry lines print only on the first start. On a first start from a terminal the dashboard opens in a browser and the Open line says so; `--no-open`, piped output and later starts print the same lines without opening anything. Check the dashboard loads, then stop the server with `Ctrl+C`. The seeded `config.json` is valid JSON with `port`, `projects`, `repoRoots` and the timing fields.

---

## Test 4: `--config` with an explicit path

```bash
node bin/glimmervoid.ts --config "$GLIMMERVOID_HOME/config.json" --port 4568
```

```powershell
node bin/glimmervoid.ts --config "$env:GLIMMERVOID_HOME\config.json" --port 4568
```

**Expected:** the server starts on port 4568 with no "Created default config" line. `Ctrl+C` to stop.

---

## Test 5: `--config` with a missing file

```bash
node bin/glimmervoid.ts --config ./does-not-exist.json
```

**Expected:** `Config file not found: <absolute path>/does-not-exist.json`, exit 1.

---

## Test 6: `glimmervoid doctor`

```bash
node bin/glimmervoid.ts doctor
```

**Expected:** a read-only report with no server started and nothing written: versions, where the CLI runs from, on an npm global install the npm (and pnpm, if present) global bin directory and whether each is on PATH, the agent CLIs that resolve, a `node-pty` load probe, and the resolved config path. Exit 0 even when node-pty fails to load, so read the NATIVE MODULE section.

---

## Test 7: `glimmervoid pair`

Set the remote listener port in the scratch config and start the server in one terminal:

```bash
cat > "$GLIMMERVOID_HOME/config.json" <<'JSON'
{ "port": 3455, "remote": { "port": 3456 }, "projects": [] }
JSON
node bin/glimmervoid.ts
```

```powershell
'{ "port": 3455, "remote": { "port": 3456 }, "projects": [] }' | Set-Content -Encoding UTF8 "$env:GLIMMERVOID_HOME\config.json"
node bin/glimmervoid.ts
```

In a second terminal with the same `GLIMMERVOID_HOME`:

```bash
node bin/glimmervoid.ts pair --name Phone
```

**Expected output includes:** `http://127.0.0.1:3456/pair/<token>` and `Treat this link like a password.` Opening the link in a browser pairs it.

```bash
node bin/glimmervoid.ts pair --list
```

**Expected:** a table with `ID`, `NAME`, `PAIRED`, `LAST SEEN` and `STATUS`, with a row named `Phone` once the link was opened (a minted but unopened link does not list).

```bash
node bin/glimmervoid.ts pair --revoke <id>
node bin/glimmervoid.ts pair --list
```

**Expected:** `Revoked <id>. A running Glimmervoid applies this within 30 seconds, no restart needed.`, then the row shows `revoked`. All three commands exit 0. Stop the server with `Ctrl+C`.

---

## Test 8: `glimmervoid settings`

With the scratch config from Test 7 still in place and no server running:

```bash
node bin/glimmervoid.ts settings schema --json
node bin/glimmervoid.ts settings search spike --json
node bin/glimmervoid.ts settings get posthog.trafficSpikeEnabled
node bin/glimmervoid.ts settings set posthog.trafficSpikeEnabled false
node bin/glimmervoid.ts settings set posthog.trafficSpikeEnabled maybe
node bin/glimmervoid.ts settings set remote.port 4000
node bin/glimmervoid.ts settings set telegram.botToken 123456:EXAMPLE
node bin/glimmervoid.ts settings unset posthog.trafficSpikeEnabled
node bin/glimmervoid.ts settings list
```

**Expected:** `schema` prints a JSON array with one entry per setting carrying `id`, `path`, `type`, `default`, `unit`, `effect` and `section`, and creates nothing under `GLIMMERVOID_HOME` when run without a `config.json`. `search spike` lists the settings with spike in their title first, `posthog-traffic-enabled` among them. `get` prints `posthog.trafficSpikeEnabled = true (default)`. The first `set` prints the new value and `A running Glimmervoid applies it without a restart.`, and `config.json` now carries `"trafficSpikeEnabled": false` next to a `config.json.bak` of the previous content. `set ... maybe` exits 1 with `posthog.trafficSpikeEnabled must be a boolean` and leaves the file untouched. `set remote.port` exits 1 with a message that names `config.json`, because the remote listener is not a registry setting. `set telegram.botToken` exits 1 with a message naming Settings > Telegram and `GLIMMERVOID_TELEGRAM_BOT_TOKEN`, and `config.json` stays without the token, because the command never takes or removes a secret. `unset` removes the key and names the default. `list` prints one table per settings section; a Telegram bot token or PostHog API key shows as `configured` or `not configured`, never as its value. Start the server, run the first `set` again, and the server log prints `[config] Reloaded config.json` without a restart.

---

## Test 9: tarball contents

```bash
npm pack --dry-run
```

**Expected:** the built `dist/` tree plus `scripts/postinstall.mjs`, `scripts/recover-handoff.mjs`, `scripts/prepare-build.js`, `package.json`, `README.md` and `LICENSE`. No raw `.ts` source, no `docs/`, no `.claude/`, no `config.json`. `npm run release` refuses a tarball with raw `.ts` or without `dist/bin/glimmervoid.js`.

---

## Test 10: global install from the tarball

```bash
npm pack
npm install -g ./glimmervoid-<version>.tgz --allow-scripts=node-pty,ffmpeg-static
glimmervoid --version
glimmervoid doctor
npm uninstall -g glimmervoid
```

**Expected:** the version matches, and doctor reports `node-pty  loads OK`. This is the same check the packaged install step in `.github/workflows/test.yml` runs.

---

## Environment isolation

`GLIMMERVOID_PORT`, `GLIMMERVOID_CONFIG`, `GLIMMERVOID_HOOK_URL` and `GLIMMERVOID_AGENT_URL` must never leak into an agent the session did not intend to receive them. The scrub is `buildAgentEnv` in `session/core/spawn-env.ts`, pinned by `npm test`; nothing to run by hand.

---

## Checklist

| # | Test | Pass? |
|---|------|-------|
| 1 | `--help` and `-h` print usage, exit 0 | |
| 2 | `--version` prints the package.json version | |
| 3 | Seeds a default config and starts on `--port` | |
| 4 | `--config <path>` uses that file | |
| 5 | `--config <missing>` errors with exit 1 | |
| 6 | `doctor` prints a read-only report, exits 0 | |
| 7 | `pair` mints, lists and revokes a device | |
| 8 | `settings` reads, validates and writes `config.json`, masks secrets and refuses to write them, refuses non-registry keys | |
| 9 | `npm pack --dry-run` ships only built files | |
| 10 | Global install from the tarball runs and loads node-pty | |
