# Troubleshooting

Start with `glimmervoid doctor`. It changes nothing and starts no server. It reports versions, where the CLI runs from, on an npm global install whether npm's global bin directory is on PATH, which agent CLIs it finds, whether node-pty loads, and which config file it would use.

## + Session shows no projects

A fresh install knows no projects. The **+ Session** dialog then offers to add the folder that holds your git checkouts, suggesting folders that already hold git repos, and fills the project list as soon as you add one; each subfolder becomes a project. Repository roots are also managed under **Settings**, then **Sessions**. For a single folder anywhere else, open **Run in a folder outside your repository roots** in the same dialog.

## The checklist says no agent CLI was found

Install one (for Claude Code, `npm install -g @anthropic-ai/claude-code`), then click **Rescan** in the checklist; no restart is needed. If it is still not found, the CLI is not on the PATH the server started with: run `glimmervoid doctor`, then restart Glimmervoid from a terminal where the command works.

## Studio will not start an agent

Studio runs agents over ACP only (Claude Code, Codex and Antigravity CLI are built in, plus any entry under `acpAgents` in `~/.glimmervoid/config.json`). Focus keeps PTY for every other CLI.

- **Agent has no ACP row:** Studio refuses to start an agent without an ACP row. Pick an ACP agent in the Studio picker, add an `acpAgents` row for that agent in `~/.glimmervoid/config.json`, or run it in Focus instead.
- **Migrated or stopped Studio session:** A Studio session whose agent has no ACP row stays stopped with its original agent untouched and shows the reason on its card and in its log. For a stopped Orchestrator, click **Pick agent** on the Orchestrator card (or choose **Pick agent** from its menu) to pick an ACP agent Studio can run and start it. For a stopped branch, close it from its card menu and start a new one with an ACP agent from the Studio picker.
- **Expired login in Studio:** Studio has no embedded terminal for interactive sign-in. Sign in to the agent CLI in your own terminal outside Glimmervoid (for example `claude`, `codex login`, or `agy`), then send your message again or restart the session.

## No browser notifications

- A notification appears only while the dashboard tab is in the background. A focused tab already shows the change.
- Check that the browser allowed notifications for the dashboard, and that **Desktop notifications** is on under **Settings**, **Notifications**.
- With no dashboard tab open anywhere, only Telegram can reach you. Set it up under **Settings**, **Notifications**, **Telegram**.

## `glimmervoid` is not recognized after install

The curl and PowerShell installers put `glimmervoid` in `~/.glimmervoid/bin` and add that folder to PATH for new terminals. Open a new terminal; if it is still not found, add `~/.glimmervoid/bin` (on Windows, `%USERPROFILE%\.glimmervoid\bin`) to PATH yourself, then run `glimmervoid doctor`.

## The server refuses to start: node-pty did not load

Glimmervoid checks the node-pty native module before it boots and refuses to start without it, printing the repair command. The standalone app ships node-pty built in, so this hits a source checkout or an old npm or npx install; an npx install is told to rebuild node-pty inside its own npx cache folder. node-pty ships a Linux binary built for glibc 2.28 or newer, so the usual cause on Linux is a host that cannot load it: a musl system such as Alpine, or an older glibc. There node-pty has to be compiled: install the build tools (`sudo apt install build-essential python3`), then run this from the checkout root:

```bash
npm_config_build_from_source=true npm rebuild node-pty --dangerously-allow-all-scripts
```

On macOS and Windows, leave `npm_config_build_from_source=true` off: the shipped binary is the right one there, and the variable deletes it.

## Port already in use

The server exits with `Port <port> is already in use` when the port is taken, by another Glimmervoid or another server such as a dev server. Stop that process, or start this one with `glimmervoid --port <other>`.

## Refusing to bind a non-loopback host

`GLIMMERVOID_HOST` set to anything but a loopback address is refused, because the local listener has no authentication. Use [remote access](../README.md#remote-access) behind a reverse proxy instead. `GLIMMERVOID_INSECURE_BIND=1` overrides the refusal and exposes full control of the machine to anyone who can reach the port.
