# harness

## Purpose
Manual smoke tests and harnesses run directly with `node`, separate from the automated `tests/` suite (which `npm test` runs).

## Key Files

| File | Description |
|------|-------------|
| `smoke-dormant-boot.ts` | Boots the backend in-process, verifies dormant-by-default boot and the start-session control flow |
| `probe-codex-session.ts` | Live verification of the Codex adapter against a real `codex` binary: boots the backend on a throwaway config and drives one supervised session through spawn, working, awaiting-input, approval, complete and resume. Costs one real codex turn; leaves a recording the replay fixtures are cut from |
| `probe-agent-session.ts` | Live capture for the hooked agents without a login: runs the real CLI (`gemini`, `qwen` or `copilot`) against a stub model on loopback, through approval, completion and resume; `--write-fixtures` writes `tests/fixtures/v2-<agent>-*.jsonl` |
| `probe-antigravity-session.ts`, `probe-grok-session.ts`, `probe-kimi-session.ts`, `probe-opencode-session.ts`, `probe-pi-session.ts` | Live fixture capture against that agent's real binary, like the Codex probe |
| `probe-claude-session.ts` | Live capture of the Claude Code parity scenarios against a real `claude` binary, launched with `--setting-sources project,local --permission-mode default` so the operator's own settings (auto mode, denied tools, hooks) cannot change what is recorded. Costs real claude turns; `--write-fixtures` writes `tests/fixtures/v2-claude-code-*.jsonl`. |
| `browser/harness.ts` | Headless dashboard matrix in one engine per run (`--browser` chromium, webkit or firefox): boots Vite plus the backend on a throwaway config, substitutes a fake agent via a PATH shim, drives every viewport through scripted steps, and writes screenshots, diffs and a report an agent can read. Linux and macOS only, since the shim is a POSIX `sh` script: it exits 2 on Windows |
| `browser/fake-agent.ts` | Deterministic TUI stand-in for `claude`: paints a ruler frame that is a pure function of `(cols, rows, tick)`, so a browser assertion is a two-way fixpoint against the negotiated grid rather than a screenshot diff |
| `load-cost/harness.ts` | Dashboard load cost on 3G, inspired by t3code: its scenarios mirror the rows of t3code's published 3G load graphic so the numbers compare. Boots the backend over the built `dist/client`, routes Chromium through a SOCKS5 shaping proxy (`shaping-core.ts`), and reports time, wire, gzip and parsed bytes per channel. Uses its own `scrollback-agent.ts`, because the fake agent's repaint clears scrollback. `--compare <old.json>` diffs two runs; `--profile t3-22776` instead reruns t3code PR #22776's own method (CDP throttle, desktop, app ready at loading-screen fade) for its cold and warm rows; `npm run build` first |
| `load-cost/whiteboard-bench.ts` | `--whiteboard` mode of the load-cost harness: seeds synthetic boards (`whiteboard-board-generator.ts`) into a throwaway backend and measures layout, put latency, get size, MCP reply size, and in Chromium open time plus frame times for pan, zoom and drag. `--sizes`, `--out`, `--compare`; `--server-only`, `--browser`, `--mcp` pick sections; `--media` puts pictures and pages on every tenth box. Every whiteboard tunable is set from its numbers |
| `server-load/stream-bench.ts` | Server cost of streaming sessions: forks the backend as its own process on a throwaway home with the process launcher running, starts `--sessions` fake agents (`load-cost/scrollback-agent.ts`), attaches `--viewers` data sockets each, and prints per phase (spawn, idle, stream, attach-storm) elapsed, heap, RSS, CPU per thread, event-loop delay and wire bytes. `--rate-kb`, `--seconds`, `--idle`, `--attaches`, `--cpu-prof <dir>`, `--out`; `--expect-uncompressed-local` exits 1 when a same-machine viewer negotiated compression. Linux for the per-thread CPU |
| `server-load/usage-snapshot-bench.ts` | Event-loop hold of the usage scan snapshot: seeds `--files` transcripts and a synthetic snapshot of `--entries` in a throwaway home, then runs a restore pass, a persist pass and a steady pass through the real scanner, printing per step elapsed, heap, RSS and the longest loop delay; `--budget-ms` exits 1 when restore or persist holds the loop longer |
| `speech-engine.ts` | Installs the real pinned whisper.cpp engine and a Whisper model (`--whisper <name>`, default base.en, about 158 MB) into a fresh temp folder it deletes afterwards (`--speech-dir <folder>` keeps and reuses one you own), then transcribes a pinned sample through the server's speech engine and exits 1 when its words are missing |
| `hint-latency.ts` | Times Claude and Codex PostToolUse hook round trips with and without the command hint lookup; exits 1 when the lookup adds more than 5 ms p50 on any path |
| `board-layout-cost.ts` | Times `layoutBoard` on seeded boards of the given `--sizes` (70% boxes, 30% wires, some spanning the board), best of 3; `--compare-ref <ref>` lays out the same boards with that commit's `shared/`, `--same-layout` exits 1 when the placed layout differs from the `--compare-ref` one, `--same-warnings` exits 1 when the warning list `layoutBoard` returns differs, which is capped to the first 19 and a total, so a change past the 19th shows only as a count, `--budget-ms` exits 1 over budget, `--expect-routed` exits 1 when a wire runs through a box that is not one of its ends or finds no clear route |
| `board-habits/run.ts` | Billed A/B of agent board habits: runs real `claude -p` turns per task and trial in a temp project outside any repo against each `--arm name=path` checkout (default this repo), applies an operator edit between turns on `operator-edit`, and writes each trial's tool calls, boards and pictures to `--out` (gitignored `board-habits/out/`); `--report <dir>` prints the habit table from `board-habits/habits-core.ts` |
| `code-shape.ts` | Parses TypeScript files in a directory with the shipped tree-sitter grammar and reports line counts, function counts, longest functions (including nested closures) and module-level mutables, with `--json` and `--compare` |
| `windows-update-check.ts` | Updates a running standalone Windows install in place, given its folder and process id; `test.yml` runs it against a real older release |
| `profiling/setup-pyroscope.sh` | Installs a pinned, checksum-checked Pyroscope as user service `glimmervoid-pyroscope` on 127.0.0.1:4040 with usage reports off, and points `glimmervoid.service` at it from its next restart, which needs a binary built with `--binary --profiling` |
| `profiling/setup-perf.sh` | Root half of perf profiling, run by the operator: installs `perf` and lowers `kernel.perf_event_paranoid` to 1 so kernel frames are recorded |
| `profiling/perf-record.sh` | Records the live server with `perf` for `[seconds]` (30) and writes `perf script` text to `~/.glimmervoid/profiles`; `--js-names` restarts `glimmervoid.service` with perf maps for that one recording, then restarts it without them, so JS frames get names; run from a terminal, it asks sudo for a copy of `/proc/kallsyms` to name kernel frames |
| `dashboard-perf-bench.ts` | Dashboard long-task cost in Chromium against a throwaway backend |
| `site-capture/` | Records and replays the scripted sessions behind the website and README media (`npm run site:capture`, `npm run site:record`) |
| `support/backend-harness.ts` | Shared isolated config, free high port, control socket and bounded server helpers for manual probes |
| `container/Dockerfile` | node:24-bookworm image for the Linux-only remote-mode suite (`npm run test:container`) |
| `container/remote-mode.sh` | Remote-mode integration assertions: two listeners, pairing lifecycle, revocation, Origin policy |
| `container/ws-check.js` | WebSocket probe used by that script (cookie/Origin headers, waits for a control snapshot) |

## For AI Agents

### Working In This Directory
- New AUTOMATED tests go in `../tests/` (node:test). This directory is for run-by-hand smoke scripts only.
- Smoke scripts must shut down cleanly (in-process server, no orphan listeners).

### Testing Requirements
- Run directly: `node harness/smoke-dormant-boot.ts`.
- Run the browser matrix: `npm run test:browser` (`--only <scenario>`, `--viewport <name>`, `--artifacts <dir>`, `--prove-failure`, `--headed`, `--executable <path>`, `--browser <engine>`). `npm run test:browser:engines` runs it once per engine with the same arguments, refusing `--browser` and `--executable`; `scripts/install-browsers.sh` installs the three engines.
- `--lan <this machine's IPv4> --lan-allow <device IP>` serves the same throwaway backend and fake agent to real phones instead of running the matrix, and prints the device step list (`LAN_DEVICE_STEPS`). The dashboard port has no authentication, so it refuses without `GLIMMERVOID_INSECURE_BIND=1` and destroys every connection from a peer not listed.
- `--only touch-typing-search [--seed <n>] [--budget-seconds <n>]` runs only when named: seeded random phone keyboard actions checked after every step by the oracles in `browser/typing-search-core.ts`; a failure prints its seed and a shrunk action list. `--replay-device-log <path>` replays a `--lan` pass's `device-log.jsonl` keyboard events through the same oracles; logs stay in the gitignored `browser/artifacts/`.
- `--prove-failure` adds the self-check case whose failure IS the proof, so it never sets the exit code: 0 when every other case passed and the proof bit, 1 when another case failed, 2 when the proof did not bite.
