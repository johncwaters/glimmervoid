# glimmervoid

This file is loaded into EVERY session, so it holds only what every session needs: cross-cutting conventions and a lean map. A rule about one subsystem belongs in that subsystem's own AGENTS.md, which loads when that code is open. Never restate what code shows. Size, placement and citation rot are gated by the agents-md-size gate.

## Purpose

Glimmervoid is a local agent orchestrator, not a harness: a Node.js background process that spawns and supervises coding agent sessions (Claude Code, Codex, Antigravity CLI first-class; others best effort) via node-pty, streams terminal output to a browser dashboard over WebSockets, derives session status from structural signals (agent hooks plus an OSC-0 title fallback, never screen scraping), and notifies the operator through browser notifications and Telegram.

## Architecture Map

| Path | Role |
|------|------|
| `server/index.ts`, `server/main.ts`, `vite.config.ts` | Production entry (bootstrap: handoff recovery, then the server module); frontend build and dev wiring |
| `vite.server.config.ts`, `scripts/build.mjs` | The node bundles, and the orchestrator that owns `dist/` |
| `server/runtime-paths.ts` | The ONLY derivation of where a shipped asset lives (pure core in `server/core/runtime-paths.ts`); nothing else may guess from `import.meta` |
| `package.json`, `biome.json`, `socket.yml` | Runtime/dev config; package, lint and scan policy |
| `brand-bible/`, `DESIGN.md` | Brand source of truth, validated by the auditing-brand skill; component and state rationale |
| `docs/`, `bin/` | Design records and CLI |
| `Glimmervoid.spec.md`, `*.spec.md`, `coherence.config.json`, `lexicon.json` | Coherence's files, kept so one revert turns it back on. It is off: its hooks cost each session up to 1.5 GB at every turn end, so nothing runs or checks these |
| `mcp/` | Agent MCP endpoint; all MCP code (`mcp/AGENTS.md`) |
| `cloud/` | The watcher and the server's link to it (`cloud/AGENTS.md`) |
| `server/` | Backend runtime and lanes (`server/AGENTS.md`) |
| `session/` | Session domain (`session/AGENTS.md`) |
| `session/adapters/`, `session/core/` | Agent adapters and pure session cores |
| `detection/`, `notifications/` | Status signals and notification lifecycle |
| `shared/` | Shared constants and wire contracts |
| `public/` | Browser dashboard (`public/AGENTS.md`) |
| `site/` | Public Astro website, its own npm package; reads dashboard sprites from `public/` at build time |
| `scripts/`, `tests/`, `harness/` | Release scripts, the npm test suite, hand-run harnesses |
| `marketing/` | Social assets |
| `assets/`, `dist/` | Static assets and generated build output |

## For AI Agents

### Working In This Directory

- Node >=24.15.0 (type stripping for source mode and the `.test.ts` suite; `node:sqlite` for the whiteboard store). Windows 11, Linux and macOS, developed on v24.
- Do NOT add dependencies without explicit instruction.
- A feature ships only when it works on every first-class agent (Claude Code, Codex, Antigravity CLI), pinned by the agent parity matrix: each scenario row needs a live-captured fixture per agent or a stated reason none can exist. Other agents are best effort.
- All sessions share one event loop: no sync git or fs on recurring paths (polls, turn-end, watchers). Use async `execFile` with yields. One-shot cold paths may stay sync.
- House character style: no literal em dash, en dash, ellipsis character, or emoji anywhere (source, tests, docs, commits). When code must emit one, build it via `String.fromCharCode`.
- Prefer the seam pattern: pure logic in `session/core/` or a `*-core` module, thin IO shells around it. A pure core imports no Session and reads no clock.
- Modules import their collaborators directly. A source many modules react to (a `Session`, status sources, the notification manager) is a Node `EventEmitter`, so a new listener never edits the emitter.
- Sessions are keyed by stable UUID `id`; `name` is display-only.
- Wire and persisted shapes are Zod schemas in `shared/contracts/`; boundaries parse and fail closed, and types come from `z.infer`, never hand-duplicated.

### Product scope

- A new tab or panel arrives as a pack, not a built-in: Packs is how operators add their own tabs without growing core chrome.
- On boards, agents author and the operator annotates: keeping authoring with agents and markup with the operator avoids competing board tools.

### Feature freeze

Arena, Radar, Team Review, Usage's data side (`server/usage/` and the usage store) and the celebration extras (flying animals, nyan cat, merge celebration) stay on as today and take fixes for crashes, data loss, security and performance, or removals the operator asks for, with no feature work (Packs and the Usage view are not frozen). When asked to add to one, stop and tell the operator. `tests/gates/frozen-paths.json` lists their paths; the frozen-features gate fails a change under them that `tests/gates/frozen-changes.json` does not record as `crash`, `data-loss`, `security`, `performance` or `removal`.

### Testing Requirements

- Before claiming completion, run `npm run typecheck` and `npm run test:covering` (which selects and runs the tests covering your diff). A pull request needs the full `npm test`; the maintainer's host runs it and `npm run build` only on the operator's ask (out of memory).
- Every operator-visible change (feature, fix, removal, dependency bump) lands with an entry under `## [Unreleased]` in `CHANGELOG.md`, written for the operator, because `scripts/release.ts` publishes that section verbatim as the GitHub release notes. Tests-only, refactor and internal docs changes need none.

## Invariants

| Subsystem | Rules live in |
|---|---|
| Status Detection, Operator Hooks | `detection/AGENTS.md` |
| Agent Adapters | `session/adapters/AGENTS.md` |
| Session Spawning, Auto-Resume and Shutdown, Session Recording | `session/AGENTS.md` |
| Notifications | `notifications/AGENTS.md` |
| Worktree Auto-Rebase, Worktree Cleanup, Worktree Base Branch, Remote Branch GC, Review Cases, Held Questions, Session Trace, Security: Trust Boundary, Transport and Session Identity, Session Temp Folders, Telemetry | `server/AGENTS.md` |
| Ephemeral Lane Write Boundaries, Lane PostHog MCP | `server/lanes/AGENTS.md` |
| Usage Tracking | `server/usage/AGENTS.md` |
| Team PR Review, Shared GitHub Store | `server/github/AGENTS.md` |
| Radar / PostHog Auto-Fix | `server/radar/AGENTS.md` |
| Dashboard Layouts | `public/AGENTS.md` |
| Watcher Link | `cloud/AGENTS.md` |

## Coding Style

- No classes unless the pattern genuinely requires instance state.
- Async code throws or rejects; the route, timer or listener that started the work catches it, because an escaped throw is only logged on its way to killing the one process every session shares.

## Development Workflow

- `npm run dev` - Vite dev server with HMR on 5173, backend attached via plugin (one process)
- `npm run build` / `npm start` - whole package to `dist/` (dashboard, node bundles); the built server entry
- `npm test` - the `node:test` suite; `npm run test:container` adds the Docker remote-mode run

## Dependencies

Runtime: `express`, `ws`, `node-pty` (a real PTY; needs C++ build tools, VS Build Tools on Windows), and browser-only `@xterm/xterm` with `@xterm/addon-fit` and `@xterm/addon-webgl`, `@pierre/diffs` (the Changes diff, lazy-loaded), `@revolist/revogrid` (the board sheet grid, lazy-loaded), and `@aiden0z/pptx-renderer` (board decks, only inside the sandboxed deck frame).

`@xterm/headless` with `@xterm/addon-serialize` and `@xterm/addon-unicode11` keeps a server-side screen per live session (`session/screen-keeper.ts`). `zod` defines every wire and persisted shape. `cc-safety-net` backs Sane YOLO, the risky-command catcher. `sharp` and `ffmpeg-static` make the small WebP previews of whiteboard media. `@stackline/xlsx` reads an XLSX workbook into the CSV per sheet a board shows.

`fs-native-extensions` gives the kernel file locks that mark a session temp folder in use (`server/AGENTS.md`, Session Temp Folders).

`@modelcontextprotocol/server` and `@modelcontextprotocol/node` serve the agent MCP endpoint, the one integration every agent CLI speaks.

`httpxy` forwards the doorman's HTTP and WebSocket traffic to each tenant server, so the doorman owns only routing, the wake hold and its header rule.

`@mediapipe/tasks-vision` reads hand poses for camera gestures (browser-only, lazy-loaded). It stays pinned at 0.10.35 because 1.0.0 and later send usage reports to Google.

`croner` parses wake times and cron patterns.

`@pyroscope/nodejs` is a dev dependency: only a source checkout or a `--binary --profiling` build can stream the server's profiles to `GLIMMERVOID_PYROSCOPE_URL`, so installs never carry its native code.

`@anthropic-ai/sandbox-runtime` sandboxes sessions (`sessionSandbox`; on macOS only its proxy), keeping the server's home, vault and credentials from agents.

`solid-js` and `@solidjs/web` provide the Solid 2 component model for dashboard islands (client-only; compiled by `@solidjs/vite-plugin`).

`@kobalte/core` gives islands headless focus, keyboard, ARIA and positioning under our own styles; the Solid plugin compiles its `.jsx`, the one package `vite.config.ts` lets it.
