# session

## Purpose
The session domain: the stateful Session class (lifecycle, timers, hook ingestion) over a session driver, its always-on recorder, and the pure cores it delegates to.

## Key Files

| File | Description |
|------|-------------|
| `sessions.ts` | Session class over a PTY driver (`driver` option) driving the 9-state machine |
| `session-background-tracking.ts` | Stateful background-work, readiness-gate, and scheduled-wakeup collaborator |
| `screen-keeper.ts` | One headless xterm per live session (serialize addon via `createRequire`), owned by `session-output.ts` so the keeper and the ring see the same bytes; pure resize ordering in `core/screen-keeper-core.ts` |
| `drivers/` | `driver.ts` is the seam a session runs an agent through; `create-driver.ts` builds the PTY driver; `pty-driver.ts` owns the PTY, its paste path, resize and screen keeper; `terminal-host.ts` starts it in the terminal keeper, or here when no keeper runs |
| `session-takeover.ts` | What a restarted server needs to go on with an agent that kept running; the record's shape is `shared/contracts/session-handover.ts` |
| `terminal-keeper/` | The process that holds terminals while the server restarts, and the server's client for it |
| `session-recorder.ts` | Always-on JSONL recorder of PTY data + signals; feeds `detection/replay.ts` |
| `hook-relay.ts` | Standalone command-hook relay (every non-Claude agent, plus Claude's SessionStart): stdin envelope to the local hook ingress, always exit 0; never required by the server (decisions in `core/hook-relay-core.ts`) |
| `adapters/` | One adapter per supervised agent CLI plus the registry (`adapters/AGENTS.md`) |
| `core/` | Pure cores of a SEAM EXTRACTION from `sessions.ts`: no IO, no Session import (see `core/AGENTS.md`) |

## For AI Agents
- New Session logic that can be pure goes in `core/`; the class keeps only state and side effects.
- Read `detection/AGENTS.md` (Status Detection) before touching transitions or the completion gate.

## Invariants

### Session Spawning

- A PTY session spawns only through `session/drivers/terminal-host.ts`, scrubbing env via `session/core/spawn-env.ts` and never using `shell: true`, so spawn sites stay auditable, command-injection free, and isolated from parent Glimmervoid secrets.
- Keep the terminal keeper small and its protocol unchanged: an update that raises the protocol version ends every running agent, since the new server cannot talk to the keeper that holds them.
- Claude CLI produces zero output with piped stdio, so a real PTY is required.
- Resolve-then-branch: a PE image spawns directly, a shim falls back to `cmd.exe /c`, avoiding cmd's double command-line parse and console-title write (`session/core/spawn-command.ts`).
- The env scrub removes the Glimmervoid marker vars, or Claude believes it runs inside itself.
- On Linux with `graphical-session.target` inactive and no `DISPLAY` or `WAYLAND_DISPLAY` in the server env, a spawn gets `DBUS_SESSION_BUS_ADDRESS=disabled:`: Codex reads the portal at startup, and a portal woken before login never loads the desktop backend, breaking screenshots for the whole session. Probed per spawn, since a pre-login server never sees the display vars (`session/systemd-user.ts`).
- On Linux each spawn runs under `systemd-run --user --scope` in `app-glimmervoid-sessions.slice` when the probe passes: node-pty has no pre-exec hook, and scope mode execs in place, so the PTY pid stays the agent's. The session bus moves to `-E` because systemd-run cannot connect through `disabled:`. A scope leaves the server's cgroup, so it binds to the scope of the terminal keeper, or to the server's user unit when the server holds the terminal (or a crash orphans it), and scopes stay off while that unit caps memory on itself, which a scope would escape (`session/core/session-scope-core.ts`).

### Auto-Resume and Shutdown

- The Claude session id is captured from WHICHEVER main-agent hook arrives: SessionStart does not reliably fire, and keying it there left boot auto-resume dead in production.
- It persists at HOOK time, not shutdown, which makes a hard kill lossless. Shutdown never writes config, since `wasActive` surviving IS the resume signal.
- A session fact that a hook or the agent's screen will not report again goes into the handover record, or the next server never learns it: a kept agent gets no fresh start to rebuild it from.
- Boot skips a session idle past `AUTO_RESUME_IDLE_CUTOFF_MS`. Its `lastWorkedAt` moves only when a turn starts or ends (or is first seeded), never on a boot resume that has one, or an idle tab never ages out.
- Spawned sessions live outside the config, so each keeps its own file in `spawned-children`. A `server_stopped` teardown must never settle one: treating shutdown as the parent ending deleted every child's worktree, messages and conversation link. Restore them before the machine link listens: a home gives up on any session it placed that the first list leaves out.
- No captured id means dormant; never guess with `--continue`. A stale id fails the session, flipping `wasActive` false, so there is no retry loop.
- Cleanup waits for the killed PTY tree's reap, a surviving handle inside a worktree having failed the discard and leaked the checkout.

### Session Recording

- Signal-level recording is ON by default: the detection design is only debuggable after the fact, and an incident with it off costs a reconstruction, not one grep.
- Recordings land in `~/.glimmervoid/recordings`, never cwd-relative, or an always-on recorder scatters files through whichever repo launched it.
