# Glimmervoid

[![CI](https://github.com/johncwaters/glimmervoid/actions/workflows/test.yml/badge.svg)](https://github.com/johncwaters/glimmervoid/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24.15-brightgreen.svg)](https://nodejs.org)
[![Platform: Windows | Linux | macOS](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-0078d4)](https://github.com/johncwaters/glimmervoid)

**Your coding agents show what they mean, right beside the terminal.**

[glimmervoid.dev](https://glimmervoid.dev)

Glimmervoid takes a feature from start to finish. Every agent works in its own git worktree, status comes from the agent's own hooks, and the one session that needs you comes to the front. Review and merge from the same page.

It is an orchestrator, not a harness. Your coding agents run unmodified with your own login, subscription, skills, hooks and settings, talking straight to their model: Focus keeps the terminal and Packs add tabs. It runs free on your own computer. Glimmervoid is developed inside Glimmervoid.

![Glimmervoid dashboard replaying scripted sessions: one answers why an invoice is off by a cent with a flow diagram in the Display pane beside its terminal, while six more work in the session rail](assets/pictures/glimmervoid-demo.gif)

## Quickstart

**1. Install and start it.** The standalone binary needs no Node. Linux and macOS:

```bash
curl -LsSf https://github.com/johncwaters/glimmervoid/releases/latest/download/glimmervoid-installer.sh | sh
glimmervoid
```

Windows (PowerShell):

```powershell
powershell -c "irm https://github.com/johncwaters/glimmervoid/releases/latest/download/glimmervoid-installer.ps1 | iex"
glimmervoid
```

Homebrew:

```bash
brew install johncwaters/tap/glimmervoid
glimmervoid
```

The curl and PowerShell installers put `glimmervoid` and its updater `glimmervoid-update` in `~/.glimmervoid/bin` and add that folder to your PATH; open a new terminal if `glimmervoid` is not found yet. Homebrew keeps it in its own folder and updates it with `brew upgrade glimmervoid`.

Glimmervoid is no longer published to npm; 0.54.0 was the last npm release. An npm or npx install switches over from the dashboard: open Settings, System and press Update.

**2. Open http://localhost:3000.** The first start from a terminal opens it in your browser for you; pass `--no-open` to skip that.

The first start puts a Glimmervoid icon on your desktop. Double-clicking it opens the dashboard, starting Glimmervoid in the background first when it is not running, so after that you never need a terminal; shut it down from Settings when you are done. Deleted the icon? `glimmervoid shortcut` puts it back.

**3. Follow the checklist.** The empty dashboard walks you through three steps: an agent CLI it can find, the folder that holds your git checkouts, and your first session. It suggests folders such as `~/Projects` that already hold git repos, or you can type a path. With no repository yet, it can create one for you. Each subfolder becomes a project. For a folder outside your repository roots, pick **Any folder** in the **+ Session** dialog.

That is the whole setup. Allow notifications when the dashboard asks, and keep a dashboard tab open: a notification appears whenever that tab is in the background.

If something fails, run `glimmervoid doctor` and see [troubleshooting](docs/troubleshooting.md).

### From source

```bash
git clone https://github.com/johncwaters/glimmervoid.git
cd glimmervoid
npm ci
npm run build
npm start
```

`npm ci` does not run on Windows, because a dev dependency supports only macOS and Linux: on Windows, use the standalone binary or build from source in WSL.

To update, run `git pull --ff-only && npm ci && npm run build` and restart. The dashboard's update banner shows the right command for however you installed.

## Requirements

- **Node.js 24.15 or newer**, only for a source build; the standalone binary carries its own. Distro-packaged Node is usually older; use nvm, NodeSource or the official installer. Coherence, when a repository uses it, runs with the `node` on your PATH.
- **Windows 11, Linux or macOS.** CI runs the suite on Linux and installs and starts the package on Windows; macOS is tested by hand.
- **An agent CLI** on PATH: Claude Code, Codex, Antigravity CLI, pi, or another terminal agent added through a pack.
- **git** on PATH, for per-session worktrees.

`glimmervoid doctor` checks all of these.

## Supported agents

| Agent | Command | Status from |
|-------|---------|-------------|
| Claude Code (default) | `claude` | Hooks |
| Codex CLI | `codex` | Hooks, plus its session log for a plan awaiting approval |
| Antigravity CLI | `agy` | Hooks from a plugin Glimmervoid writes at each start, plus its title command for a permission dialog |
| pi (best effort), for OpenRouter models | `pi` | An extension Glimmervoid loads into it, which also asks before every tool that can change something |
| Any other terminal agent, from a pack (best effort) | your own | Terminal title only |

Claude Code, Codex and Antigravity CLI are first-class: every feature is checked against live recordings of each, so a waiting prompt, a plan, a question, compaction, sub-agents and `/clear` look the same on each card. Antigravity CLI has no compaction to show.

To run OpenRouter models, install pi 1.5.1 or newer with `npm install -g @earendil-works/pi-coding-agent`, pick pi in Add session and press **Sign in with OpenRouter**. On a linked machine, type `/login` in the pi session instead. pi keeps that login itself; Glimmervoid never stores it. pi does not start on a machine with the session sandbox on.

Add another agent with a pack: its `agentClis` section names each agent's `id`, `label` and `command`, plus optional `args`, `idleTitle` and `busyTitle`, and the agent appears once you approve the pack. The **+ Session** dialog offers only the agents it finds on PATH, and a project can default to one with `projects[].agent`.

## Features

- **Focus view.** A rail of every session on the left, the selected session's live terminal in the middle, its changes on the right. The top of the rail counts what needs you, and `Cmd/Alt+J` jumps straight to the next one from any tab.
- **A worktree per agent.** Every session in a git repo gets its own worktree, so agents never step on your checkout or each other. Review the diff while the agent keeps working; merging is the agent's job. A conflicted merge parks as **Needs a manual merge** for the agent or you to resolve.
- **Exact status.** Hooks report every state change and the terminal title fills the gaps. The screen is never scraped ([how](#how-status-detection-works)).
- **Notifications.** Browser notifications when a session needs input, finishes or fails, with your own alert sounds if you like (drop `.ogg`, `.mp3`, `.wav`, `.m4a` or `.webm` files into `~/.glimmervoid/sounds/`). Push notifications on your phone, or Telegram, cover you when no dashboard is open.
- **Phone layout.** Board, terminal and review screens, attention first, with a terminal that resizes around the keyboard.
- **Sane YOLO.** It runs in every session and lane whose agent supports it, refusing commands like `git reset --hard` and `git push --force` and reads of credentials such as SSH keys and `.env` files. It catches accidents; it is not a sandbox.
- **Usage.** Tokens and estimated cost from local Claude Code, Codex, Antigravity CLI and pi transcripts, with optional budgets.
- **Restarts.** Agents keep working while Glimmervoid restarts or crashes, and through most updates. After a stop, or an update that cannot keep them, their sessions come back with the conversation resumed.
- **Remote access** (opt-in). Reach the dashboard from another device through single-use pairing links.
- **Radar** (opt-in). Watches PostHog error tracking, pings Telegram on a spike, regression or new issue, and sends an agent to investigate. Optional auto-fix leaves a local branch; a pull request opens only after you approve it.
- **Team PR review** (opt-in). Drafts a review of each open pull request from a GitHub team in a guarded agent, optionally with your own review skill. Nothing posts until you choose Approve or Comment.

### Keyboard

Cmd on a Mac, Alt elsewhere:

| Keys | Action |
|------|--------|
| `Cmd/Alt+J` | Next session that needs you |
| `Cmd/Alt+1` to `9` | Jump to a session |
| `Cmd/Alt+Up` / `Down` | Move through the rail |
| `Cmd/Alt+0` | Add a session |

## Commands

```
glimmervoid                    # start the server on port 3000
glimmervoid --port 3001        # start on another port
glimmervoid doctor             # check the install, PATH, agents and native module
glimmervoid settings list      # read and change settings from the terminal
glimmervoid pair --name phone  # pair a remote device
```

`glimmervoid --help` lists every command.

## Configuration

Glimmervoid creates `~/.glimmervoid/config.json` on first run. Most settings live in the dashboard's **Settings** view; the rest you can change with `glimmervoid settings` or by editing the file, which the server reloads on save. Every key, default and environment variable is in the [configuration reference](docs/configuration.md), generated from the code.

Worktrees branch from each repo's default branch (`origin/HEAD`, then `main`, then `master`) unless you set `worktree.integrationBranch`.

Glimmervoid sends usage and error data under a random install id by default, never sold and never used for marketing. Turn it off in Settings > System or with `DO_NOT_TRACK=1`; [Telemetry](docs/configuration.md#telemetry) lists exactly what is sent.

## How status detection works

The obvious way to tell whether an agent is working, waiting or done is to scrape the terminal for a prompt or a spinner. That breaks on every redraw, theme change and CLI release, so Glimmervoid never does it.

Instead, each session gets agent hooks scoped to that one session, with no change to your repo. They POST every lifecycle event to a local endpoint: prompt submitted, turn stopped, notification raised, sub-agent started or finished. Hooks are the authoritative signal. The terminal title (spinner glyph means working, idle glyph means ready) covers anything the hooks miss, and a hook wins any conflict.

Three bugs shaped the details:

- **`/clear` looked like a finished turn.** It fires no hooks but flashes a spinner, then an idle glyph, in the title, so early builds sent "session complete" on every clear. Now a clear or compact resets both signals and mutes the title until the next real prompt.
- **A background sub-agent outlived its parent's turn.** The main agent's `Stop` fired while a sub-agent was still working. Now a session stays out of Complete until the live sub-agent count, reconciled against Claude Code's own `background_tasks` field, reaches zero.
- **Auto-resume silently never ran.** It waited for `SessionStart`, which Claude Code does not reliably fire on interactive startup. Now the conversation id comes from whichever hook arrives first.

Every session writes a JSONL recording of hook payloads and state transitions (never terminal bytes), and a replay harness runs recorded sessions back through the detection code as regression tests.

## Remote access

Remote access is a second listener on `127.0.0.1`, always on and answering paired devices only, that you put behind an HTTPS reverse proxy; Glimmervoid never binds a wider address unless `GLIMMERVOID_INSECURE_BIND=1` is set. Without `remote.port` it takes a free port the system picks, so set `remote.port` for a proxy to point at.

1. Add a `remote` block to `~/.glimmervoid/config.json`. `publicHost` is the hostname your proxy serves:

   ```json
   {
     "remote": { "port": 3456, "publicHost": "my-machine.example.ts.net" }
   }
   ```

2. Restart Glimmervoid. The log shows `Glimmervoid remote listener on http://127.0.0.1:3456 (paired devices only)`.
3. Point an HTTPS reverse proxy at that port. With Tailscale, `tailscale serve --bg 3456` serves `https://<machine>.<tailnet>.ts.net`, which is what `publicHost` should hold.
4. From the device, open `https://<publicHost>/`. You should see Glimmervoid's "Pairing required" page.
5. On the host, run `glimmervoid pair --name phone` and open the printed link on the device. It is single-use and expires in 10 minutes.

`glimmervoid pair --list` shows paired devices, and `glimmervoid pair --revoke <id>` removes one without a restart.

A paired device has full control of the machine as your account, so treat pairing links like passwords. Behind HTTP-mode `tailscale serve`, you can also set `"ownerLogin": "you@example.com"` in the `remote` block so only that Tailscale login gets through, on top of pairing. Only HTTP-mode `tailscale serve` strips a forged `Tailscale-User-Login` header; behind any other proxy, or `tailscale serve --tcp` or `--tls-terminated-tcp`, `ownerLogin` proves nothing.

To skip pairing links on Tailscale, also set `"trustTailscaleLogin": true`: your login then pairs a device just by opening the dashboard. Glimmervoid checks `tailscale serve status` every minute and pairs this way only while an HTTP-mode serve handler is what reaches the remote port. Any other proxy you point at the remote port defeats this, since it can pass a forged login header through. The `tailscale` command must be on the server's PATH (on macOS, use Install CLI in the Tailscale app). With this on, `glimmervoid pair --revoke` does not lock a device out while it is still signed in to your Tailscale login; remove it from your tailnet instead.

## Link another machine

A linked machine is a Linux machine you own or rent that runs your agent sessions while you work in the dashboard you already have. It serves no dashboard of its own unless you also sit at it.

1. Have ssh access to the machine from the one that runs your Glimmervoid, and Tailscale on both.
2. In **Settings**, find **Remote host setup** and choose **Set up remote host**. A session starts that installs Glimmervoid on the machine over ssh, runs it as a headless service behind its Tailscale address and links it. It asks you for the ssh target and hands you the logins to do yourself.
3. The machine appears under **Machines** in the session list, and Add Session can start sessions on it.

`glimmervoid machine list` shows each linked machine with its state and version. When a machine is behind, its line says so and has an **Update** button, which starts a session that brings it to your build. The restart can interrupt the sessions running there, so the session asks you first. `glimmervoid machine remove <name>` unlinks a machine and ends the access its link back had here.

To link one by hand, set up [remote access](#remote-access) on it, run `glimmervoid pair` there, then run `glimmervoid machine add <name> https://<publicHost> <pairing link>` here. Set `GLIMMERVOID_HEADLESS=1` in its service to serve no dashboard, and turn its `checkForUpdates` setting off so it never restarts onto a version you did not choose. Leave `GLIMMERVOID_HEADLESS` unset on a machine you also sit at.

Adding a machine links both ways when this one has a `remote.publicHost` too, so you can start sessions on either from the other. Each machine then has full control of the other. For a rented or shared host, add `--one-way` so it gets no access to this one.

## Running as a service (Linux)

A systemd user unit keeps Glimmervoid running after you log out:

```ini
# ~/.config/systemd/user/glimmervoid.service
[Unit]
Description=Glimmervoid

[Service]
ExecStart=/usr/bin/env glimmervoid
EnvironmentFile=-%h/.glimmervoid/secrets.env
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now glimmervoid
loginctl enable-linger "$USER"
```

The unit's `PATH` must reach `node`, `glimmervoid` and your agent CLIs. With nvm, set `Environment=PATH=...` or use absolute paths in `ExecStart`. For a source checkout, use `ExecStart=/usr/bin/env node dist/server/index.js` with `WorkingDirectory=` set to the checkout.

`systemctl --user restart glimmervoid` leaves the agents running, and `systemctl --user stop glimmervoid` ends them. Agents also end when no server comes back within 10 minutes. A sandboxed session is always cut off and resumed.

`secrets.env` is optional. Put `GLIMMERVOID_POSTHOG_API_KEY` and `GLIMMERVOID_TELEGRAM_BOT_TOKEN` there to keep them out of `config.json`.

## Security

Glimmervoid runs agents with your account's privileges. The local dashboard has no login and binds only `127.0.0.1` unless `GLIMMERVOID_INSECURE_BIND=1` is set, so any local process can drive it and the port must never be exposed to the network. Use [remote access](#remote-access) to reach it from elsewhere.

[SECURITY.md](SECURITY.md) has the full trust model and how to report a vulnerability privately.

## Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it says which checks to run and how merging works. Release history is in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
