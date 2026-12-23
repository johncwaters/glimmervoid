# detection

## Purpose
Status detection and change watching. Session status comes from agent hooks (HTTP, or the command relay) plus an OSC-0 title fallback; also the git watchers behind the worktree review gate.

## Key Files

| File | Description |
|------|-------------|
| `status-source.ts` | Merges hook + title signals: precedence hook > title, `ready` conflict window so a racing `awaiting-input` wins, dedup |
| `hook-source.ts` | `HookRouter`: validates the per-session bearer token, maps Claude Code hook POSTs (`Stop`, `Notification`, `UserPromptSubmit`, `SessionStart/End`, `SubagentStart/Stop`, post-tool wakeups) to signals |
| `settings-injector.ts` | Writes the per-session `--settings` file injecting HTTP hooks that POST to `POST /hook/:glimmervoidId/:event` (token in URL) |
| `osc-title-source.ts` | OSC-0 title fallback: braille or circle-halves spinner = `working`, idle glyph = `ready`, unknown glyph = `unknown` (never a guess, never `awaiting-input`) |
| `replay.ts` | Version-aware replay harness: drives `session/session-recorder.ts` JSONL recordings (v1/v2) through the detection stack |
| `worktree-watch.ts` | fs.watch on the per-worktree gitdir; nudges `session/sessions.ts` to recompute the diff when git state moves. Watch-only, no parsing |
| `integration-ref-watch.ts` | Reflog-based listener for integration-branch movement (e.g. another session merged into develop) that no local worktree event would surface |
| `rerere-watch.ts` | Watches the rerere cache so a recorded resolution can retrigger a parked rebase |
| `watch-debounce.ts` | Shared debounce-into-trailing-call + stop lifecycle used by `worktree-watch.ts` and `integration-ref-watch.ts` (both single-directory fs.watch listeners) |

## For AI Agents

### Working In This Directory
- Keep the bearer-token check in `hook-source.ts`; it guards the hook write ingress (see `server/AGENTS.md`, Security).
- Watchers are listeners, not pollers: they say "look again", `session/sessions.ts` recomputes the truth. Keep recompute work async (shared event loop).
- Signal-to-transition decisions live in `session/core/status-mapper.ts`.

### Testing Requirements
- Detection behavior changes must keep the replay harness green against the `tests/fixtures/*.jsonl` recordings; add a fixture for a new signal scenario.

## Invariants

### Status Detection

- Machine signals only: hooks authoritative, OSC-0 title a fallback that never emits `awaiting-input`. Scraping the rendered TUI false-fires on redraw races (`session/core/status-mapper.ts`; why in `docs/postmortem-terminal-detection.md`).
- A held `ready` is cancelled by `working`/`resume` in the conflict window, since resolving it fired a false COMPLETE after a fast re-prompt; `/clear` and `/compact` latch the title off likewise. `idle_prompt` is low confidence: it may only confirm quiescence from RUNNING.
- A main `Stop` is held for live work; an orphan `SubagentStop` proves a lost Start, so an empty Stop waits one quiet window (2026-08-25 recordings).
- A held ready releases on live evidence, never the count, sequence-ordered, its quiet window starting at the first evaluation that OBSERVES the drain (false COMPLETEs, 2026-08-14).
- A title signal never cancels a ready held over background work once hooks report turn starts (a quiet-window hold still takes it, since a blocked Stop continues with only the title): Claude spins its title while it waits on a background workflow, which left a child's wake line unsent for 9 minutes (2026-12-23).
- Declared entries age from first sighting of each id: `shell` has no completion hook, while `monitor` and service `shell` commands (`npm run dev`, `pnpm start`, `http.server`, etc.) must never gate a finished turn; snapshot refreshes once pinned cards WORKING.
- A nested agent inherits `GLIMMERVOID_HOOK_URL`, so `session/core/conversation-ownership.ts` decides for every agent which conversation owns the session, and a foreign one is dropped before `onEvent` and `onSignal`: a nested `codex exec` once replaced the saved resume id (2026-12-17). Codex `/new` looks the same except that it needs a closed turn, and an interrupted turn sends no `Stop`, so session state closes the turn too.

### Operator Hooks

- The Settings Hooks page's records (`config.hooks`) are appended to the per-session settings file AFTER Glimmervoid's own entries for the same event, never merged into `~/.claude/settings.json`: a session with none configured writes a byte-identical file, and no operator hook can displace a status callback.
- The core (`session/core/user-hooks-core.ts`) is the one validator; the control handler, the spawn path and a hand edit of config.json all pass through it, and an unreadable record is dropped there rather than failing the spawn.
