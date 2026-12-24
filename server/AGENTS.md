# server

## Key Files

| File | Description |
|------|-------------|
| `backend/` | Express + WebSocket server factory and its wiring, one concern per file |
| `session/` | Session construction, config reconciliation, one-time event wiring, docs and trace |
| `control-handlers.ts` | Control-WebSocket shell: deps types, group assembly, dispatch and the connection listener |
| `control/` | Control plane by operator surface: `control/control-context.ts` (helpers every group shares), `control/core/control-dispatch-core.ts` (pure group merge and invalid-request replies), `control/handlers/` (one group per surface, each owning its handlers, invalid-request replies and connect frames; never imports another group) |
| `server-lifecycle.ts` | Boot/shutdown helpers; restart strategy in `core/restart-strategy.ts` |
| `ws-sender.ts` | Data-WebSocket sender: batching and backpressure |
| `data/claude-pricing.json` | Bundled LiteLLM pricing snapshot |
| `spawn-gate.ts` | Serial start queue, memory admission and heavy-command gate |
| `lanes/` | Ephemeral and interactive lane spawning, logging and status (`lanes/AGENTS.md`) |
| `trace/` | Session trace lane behind the `trace-wiring.ts` shell: one context, then record store, checkpoints, transcript drain, subagent capture and session binding factories, each importing only those before it |
| `usage/` | Usage lane: transcript scanner, pricing loader, lane ledger and wiring (`usage/AGENTS.md`) |
| `github/` | GitHub lanes: my PRs, team PR review and its reaper and thread judge, `gh` queries, the shared clock and rate limit (`github/AGENTS.md`) |
| `radar/` | Radar lane: the PostHog API client, poller, wiring and report, with its cores (`radar/AGENTS.md`) |
| `machines/` | Links to the operator's other machines: `machines/machine-registry.ts` applies changes, `machines/machine-links.ts` holds one `machines/machine-link.ts` per entry, `machines/link-endpoint.ts` answers the other side, `machines/machine-frames.ts` forwards its sockets, routes and agent pages through `preview-proxy.ts`, lifecycle in `machines/core/machine-link-core.ts` |
| `git/git-workspace.ts` | Runs every `git worktree` command (gated) |
| `config-store.ts` | Runtime config load/save/defaults |
| `child-process-safe.ts` | Sole `node:child_process` importer (gated); on Linux it hands buffered and `isShortLived` launches to `session/process-launcher.ts` (`process-launcher/launcher-client.ts`), because fork cost grows with server memory |
| `update-check.ts` | Release check at startup and every 15 minutes |
| `core/branch-sync-core.ts` | Pure ahead/behind decisions for the branch-sync indicator |
| `core/restart-strategy.ts` | Pure restart strategy, keyed on systemd's `INVOCATION_ID` or `GLIMMERVOID_SUPERVISOR=launchd` |
| `core/upgrade-route.ts` | Pure WS-upgrade target classification by PATHNAME |

## For AI Agents
- Every lane's `stop()` is awaited under a bound, or a restart runs a fresh backend while the old one still writes the same state file; an overrunning lane is named and left behind.
- The published package ships `dist/` only and runs built `.js`, because Node refuses type stripping inside `node_modules`.
- Environment-provided secrets resolve in the config loader and are stripped from every write, so a dashboard save cannot re-persist them; the bound variables live in `server/core/config-secrets-core.ts`.
- Session worktrees use the configured integration branch, or each repo's default branch when unset. Origin is the source of truth; never hardcode a branch name (gated).
- Before saying no newer build exists, read GitHub `releases/latest` (npm stopped at 0.54.0, so `npm view glimmervoid version` misleads) and the `[update]` lines in `~/.glimmervoid/logs/server.log`, which name a staged build and a rollback.
- One backend holds a Glimmervoid home at a time via an exclusive kernel lock on `server.lock` plus `server.lock.json` metadata (`server/home-lock.ts`), acquired before log/config writes so a second server cannot clobber shims, scratch folders, or state files unless `GLIMMERVOID_ALLOW_SHARED_HOME=1` is explicitly set (scrubbed from all child envs in `session/core/spawn-env.ts`). Within one process a second acquire shares the held lock until its last holder releases, because Vite's dev restart builds the new backend before closing the old one.
- Only the backend that owns its home (holds `server.lock`, or the sole one where native locks cannot load) writes the CLI shims; a shared-mode backend never writes one, because every session's push and signing run whatever launch line the shims hold. Every session start re-verifies and repairs all three (`server/session/session-factory.ts`), also when the repository has its own credential helper.
- A backend start from a process carrying a session marker (`GLIMMERVOID_AGENT_URL` and siblings, `server/core/home-lock-core.ts`) refuses the operator's default home, as its home or as its config folder (the shims sit beside the config), inside the lock acquirers before any write, and `GLIMMERVOID_ALLOW_SHARED_HOME` does not lift it: reviewer subagents and their tools inherit the session's env but not its prompt rules (incident 2026-11-27). Client subcommands never take the lock, so they keep working there.
- `server/main.ts` never reads `--port`; only `bin/glimmervoid.ts` turns it into `GLIMMERVOID_PORT`, so a direct `node dist/server/index.js --port N` ignores it.
- Server cost was measured 2026-11 as the usage scanner's full transcript rescan on every start, not the runtime: Bun and other allocators were measured and dropped, so start-cost work goes to the scan, not a runtime swap.

## Invariants

### Worktree Auto-Rebase

- It rides the existing change funnel (no timer) and runs BEFORE the signature dedup, since a moved integration branch leaves the signature byte-identical. Every guard is pure in `session/core/rebase-gate.ts`, and the guard ORDER is the order of its checks.
- WAITING is the load-bearing exclusion: it is a permission prompt PAUSING a turn, and the agent resumes into the files an unattended rebase would have rewritten under it.
- `rebaseOnly` never stashes and merges nothing back: it runs unattended under a live agent, so a dirty tree is a hard refusal.
- A conflict is never escalated: the worktree is left byte-identical for the operator's own Merge. Any failed attempt, not only a conflict, sets the cooldown key of both shas, since a stop with no unmerged path (an unsignable commit) retried every check; a sibling's resolution retriggers it.
- `rebaseOnly` rewrites only the session's own branch: a branch the agent checked out (a pull request) has a base Glimmervoid does not know.
- Which paths rerere replayed is deliberately unreported: git clears `MERGE_RR` as it resolves, so any list would be a guess, and a guess in a forensic trace is worse than a silence.
- rerere config is seeded only when UNSET, an operator who disabled it meaning it. A rebase suppresses the change funnel while it runs, or the review gate self-heals to none mid-rebase.

### Worktree Cleanup

- Every worktree Glimmervoid adds inside its home is locked with its own reason, because guarded sessions are denied that folder yet can write the shared `.git`, so their `git worktree prune` would drop it; only Glimmervoid unlocks it, and branch GC treats that lock as unlocked.
- A dead session's worktree is deleted only once its work is in git: boot reconcile parks tracked, untracked and ignored `.env` files on `refs/glimmervoid/parked/<session id>/<folder>` first, and any park failure keeps the folder, so cleanup cannot lose work (`server/owned-paths-ledger.ts`).
- A worktree is moved aside or parked only when its index holds no gitlink: an embedded repository's commits live only in the folder, and neither a trash rename nor a parked commit carries them.

### Worktree Base Branch

- A worktree's fork-base marker pins its base across restarts. With no configured branch, a marker whose branch the detected default already absorbed, or whose branch is gone, migrates to that default, so an abandoned staging branch stops showing landed commits as pending review; a marker holding commits the default lacks is kept.

### Remote Branch GC

- Deletion needs ancestry or tree-containment proof (`server/core/merge-proof-core.ts`) or staleness, any probe failure keeps it, and the push is a leased qualified refspec on that listed tip, so cleanup cannot lose a branch; `dryRun` traces would-delete.

### Held Questions

- Every held hook fails OPEN and its reply is written AT MOST ONCE, never after the socket closed: a fired hook timeout destroys the socket in silence, so a late write is a no-op.
- In-turn child-channel notices reach busy recipients at the next tool boundary on each agent's own hook reply (`PostToolUse` `additionalContext` for `toolHookContext` agents, gated by an unread flag on Codex; `PreInvocation` `injectSteps` for Antigravity) plus non-`read` MCP replies, carrying only the Glimmervoid-authored read instruction (never message body). Only live non-subagent hook delivery or a submitted PTY wake line quiets unread, so a hook-delivered notice never wakes again at turn end; an MCP reply leaves it waking, because MCP cannot prove the caller is the main loop and a duplicate beats a loss. Posts, takes and wake quiets log `[child-channels]` lines (`server/core/child-channel-core.ts`, `session/core/refocus-core.ts`, `server/backend/backend-http.ts`).
- A child's AskUserQuestion, held for its parent, has its own URLs (`permissionrequest-conversation`, released by a matching `posttooluse-conversation`) (`session/core/claude-approval-core.ts`).
- ExitPlanMode is held only while `planGate.enabled` is on, on its own URL (`permissionrequest-plangate`), so a dashboard Approve or Reject answers it; off, it answers in the agent's own terminal (`session/core/plan-gate-core.ts`).

### Security: Trust Boundary

- Glimmervoid binds localhost only. Any local PROCESS is trusted; it is deliberately NOT "any local web page", and three layers keep a page on another local port out of the control WS.
- Host allow-list first (`server/core/host-policy.ts`). An ABSENT Host passes, since rebinding always carries a name and refusing it would only break HTTP/1.0 clients.
- Port-exact Origin, the port read from the socket so nothing a client sends decides it; a mismatch falls THROUGH to the allow-list. Browser channels demand an Origin, non-browser ingresses do not.
- A per-process page token guards local control, data and transfer upgrades, riding the query string since a browser cannot set a WS handshake header. `GET /control-token` refuses a disallowed Origin outright.
- Trust is the LISTENER PORT, never a header or IP: a reverse proxy makes remote traffic look loopback, so an IP or `X-Forwarded-For` rule would hand every visitor local trust.
- Sessions reach `/hook` and `/agent` on their OWN loopback listener, never the dashboard port, and that port must not also serve `GET /control-token` or the control WS.
- `POST /pr-action/:runId/report` stays on the dashboard port: its caller is a server-started PR action command that outlives restarts, and the session listener's port is fresh each boot.
- A pairing cookie is RCE as the server account, the control WS accepting any project path plus `dangerouslySkipPermissions`. Pairing URLs are single-use, short-TTL, never logged or stored in plaintext; the store fails CLOSED on corruption.
- The `/pair/*` and home screen icon exemptions are judged on the DECODED pathname: `express.static` resolves dot segments, so an un-normalized check served the dashboard bundle under `/pair/%2e%2e/`. Home screen icons are exempt by exact path only, because iOS fetches the touch icon without the pairing cookie and a prefix let `..%5C` traverse on Windows.
- Remote config is unreachable from the control WS. The remote listener is always on, because the watcher's nudges and paired devices both enter there. Binding wider needs `GLIMMERVOID_INSECURE_BIND=1`.
- A dashboard socket reads or saves only a path its session surfaced through `glimmervoid edit`, plus reads an image that doc showed when the agent surfaced it, outside code fences, by an image extension on the real path (capped), and every read and save re-runs containment against the checkout, so the browser never widens file access past what the agent token surfaced.
- Two HTTP write ingresses. `POST /hook/:glimmervoidId/:event` keeps its per-session bearer token, and its RESPONSE is also an ingress, so only Glimmervoid-authored text may be injected. A lane prompt carries untrusted text only in its `untrusted.json` payload, and inline text only inside a fence it cannot close (`fencedUntrusted`, or the digest markers of `fencedUntrustedSections` for titles). `POST /upload/:sessionId` sits behind remote-auth with a size cap; a non-image upload keeps only a sanitized extension from the client name, never the name itself.

### Machine Links

- A stored machine credential is a pairing cookie, so it is RCE on the linked machine: it lives only in `machine-links.json` (0600, fails closed on corruption) and never enters a log line, a reply or a control frame (`server/machines/machine-credentials.ts`).
- Machines link by protocol number, never by build, because the machines update at different times. A change an older machine would misread bumps `MACHINE_LINK_PROTOCOL_VERSION` (`shared/contracts/machines.ts`): the machine-link-shapes gate stops a changed message until you bump it or record why both sides read it; the keyed frame path it cannot see.
- A power command comes only from `config.json`: a message names a machine, never a command, no node value enters one, and its arguments, maybe tokens, stay unlogged and unsent.
- A paired device reaches a linked machine only through a frame path bound to its device id (`server/machines/core/machine-proxy-core.ts`), and then acts there as a full dashboard, so the path is the whole permission. The home page starts and opens the machine's sessions itself over that path and never loads its dashboard: a headless node (`GLIMMERVOID_HEADLESS`, `server/main.ts`) has none. The path is handed only on the viewer's own control socket and dies with either pairing, the link (a refused protocol included) or the process; a relink never revives it. Never crossing: the stored credential toward a browser, the home credential toward the machine, `/pair/` and `/machine-link/`, and the machine's own machine frames (one hop, which that machine also refuses by `LINKED_HOME_HEADER`).
- Knowing the full path is the only guard on a linked machine's control token, so no dashboard page is navigable there; a nested page an agent made moves to a narrower path sent without the credential, and a request without fetch metadata is refused. Refuse unknown navigations, never list known ones.

### Session Trace

- A new trace may bind before its transcript exists because Claude's first hook precedes file creation; it tails the vendor transcript itself on the pure tail core and never a shared tail source, because one shared cursor and slot table leak one lane's lifecycle into the other; hook bodies are never the source, since they cap at 64 KB and carry no thinking or skill body (`server/core/trace-tail-core.ts`, `server/trace/trace-transcript-drain.ts`).
- A trace file is keyed by Glimmervoid session UUID under `~/.glimmervoid/traces`, never by project name, because a recording keyed by project name cannot answer what one terminal did (`server/trace/trace-record-store.ts`).
- Trace bodies cross any authenticated control socket only on explicit request, never as a push, because a paired remote client can already type into the terminal and read the transcript file itself, so a refusal here protects nothing.
- Subagent transcripts are tailed by a per-path offset kept in the checkpoint, committed only at a complete line, and recovery never resumes at zero for a non-empty trace: an early return on a seen path lost every record a resumed subagent appended, and a lost checkpoint once replayed a whole transcript.

### Transport and Session Identity

- The dual WebSocket split is deliberate: do NOT merge the channels. They want opposite loss policies (data drops and backfills by offset, control JSON must not drop), `bufferedAmount` is per-socket so one buffer cannot tell which stalled, and one stream would let a PTY flood block a kill frame.
- Control backpressure drops only what the next push repairs, and a type not listed as refreshable is never droppable, so a new frame cannot silently go stale under load.
- Both servers are heartbeat-reaped: focus suppression and the zero-connections gate on pack Telegram messages COUNT open connections, so a half-open socket silently blocks the channel of last resort. Every such gate reads `viewerControlClientCount`.
- Resize is arbitrated by ACTIVE VIEWER: a claim wins and a departure hands the PTY to the most recent survivor, since last-write-wins left a desktop stuck at a phone's column count forever.
- ANSI is parsed in the browser for display and in the server keeper for attach, because raw bytes are only correct at the width that produced them.

### Session Temp Folders

- `fs-native-extensions` (`fcntl` OFD, `flock`, `LockFileEx`) marks a session temp folder in use, because Node core has no file lock and the kernel drops one when its holder dies, which a pid record cannot tell from pid reuse. A load failure leaves folders to the 7-day age gate (`server/session-temp/session-temp-locks.ts`).

### Telemetry

- Telemetry copies no T3 Code (pingdotgg/t3code) design choice. It sends no hash of an account id, value read from another tool's login, or free notice text: a hash under a public salt still links an install to its account. Never merge profiles (`$merge_dangerously`): Delete my data deletes a whole profile, so a merge would let one install's deletion erase another's. The strict schemas in `shared/contracts/telemetry.ts` refuse those fields.
