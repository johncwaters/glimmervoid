<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-06-10 | Updated: 2026-06-10 -->

# detection

## Purpose
Status detection and change watching. Session status is derived from machine-emitted structural signals: authoritative Claude Code HTTP hooks plus an OSC-0 title fallback, merged with precedence and conflict handling. Also home to the event-driven git watchers that power the worktree review gate. NO screen scraping anywhere.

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
| `watch-debounce.ts` | Shared debounce-into-trailing-call + stop lifecycle used by `worktree-watch.ts` and `integration-ref-watch.ts` (both single-directory fs.watch listeners) |

## For AI Agents

### Working In This Directory
- The PTY data path does NO content parsing beyond scanning for OSC-0 titles. Do not reintroduce body/line scraping.
- Hook signals are authoritative; the title source is fallback only and must never emit `awaiting-input`.
- Keep the bearer-token check in `hook-source.ts`; it is the trust boundary of the only HTTP write ingress.
- Watchers are listeners, not pollers: they say "look again", `session/sessions.ts` recomputes the truth. Keep recompute work async (shared event loop).
- The signal x state transition matrix lives in `session/core/status-mapper.ts` and is documented in `docs/postmortem-terminal-detection.md`.

### Testing Requirements
- Detection behavior changes must keep the replay harness green against the `tests/fixtures/*.jsonl` recordings; add a fixture for a new signal scenario.

### Common Patterns
- Sources emit normalized signals; `session/sessions.ts._onStatus` + `session/core/status-mapper.ts` decide transitions.
- Injected dependencies (watcher factory, session map, recheck fn) so modules unit-test without a real fs or backend.

## Dependencies

### Internal
- `session/sessions.ts` - consumes StatusSource, owns transitions
- `session/session-recorder.ts` - produces the JSONL that `replay.ts` consumes
- `../session/core/status-mapper.ts` - the pure signal-to-event decision

<!-- MANUAL: Any manually added notes below this line are preserved on regeneration -->

## Invariants

Each entry is a rule, its why, and where it is pinned. Mechanism lives in the code.

### Status Detection

- Machine signals only: hooks authoritative, OSC-0 title a fallback that never emits `awaiting-input`. Scraping the rendered TUI false-fires on redraw races (`session/core/status-mapper.ts`, `docs/postmortem-terminal-detection.md`).
- A held `ready` is cancelled by `working`/`resume` in the conflict window, since resolving it fired a false COMPLETE after a fast re-prompt; `/clear` and `/compact` latch the title off likewise. `idle_prompt` is low confidence: it may only confirm quiescence from RUNNING.
- A main `Stop` is held for live work; an orphan `SubagentStop` proves a lost Start, so an empty Stop waits one quiet window (2026-08-25 recordings).
- A held ready releases on live evidence, never the count, sequence-ordered, its quiet window starting at the first evaluation that OBSERVES the drain (false COMPLETEs, 2026-08-14).
- Declared entries age from first sighting of each id: `shell` has no completion hook, while `monitor` and service `shell` commands (`npm run dev`, `pnpm start`, `http.server`, etc.) must never gate a finished turn; snapshot refreshes once pinned cards WORKING.
- Antigravity hooks from a nested `agy` conversation that inherited `GLIMMERVOID_HOOK_URL` while the main conversation is active are tagged `isForeignConversation` in `session/core/antigravity-plugin-core.ts` and dropped before `onEvent` and `onSignal` in `detection/hook-source.ts`, so a nested probe's `Stop` cannot complete the outer session.

### Operator Hooks

- The Settings Hooks page's records (`config.hooks`) are appended to the per-session settings file AFTER Glimmervoid's own entries for the same event, never merged into `~/.claude/settings.json`: a session with none configured writes a byte-identical file, and no operator hook can displace a status callback.
- The core (`session/core/user-hooks-core.ts`) is the one validator; the control handler, the spawn path and a hand edit of config.json all pass through it, and an unreadable record is dropped there rather than failing the spawn.

### Session Recording

- Signal-level recording is ON by default: the detection design is only debuggable after the fact, and an incident with it off costs a reconstruction, not one grep.
- Recordings land in `~/.glimmervoid/recordings`, never cwd-relative, or an always-on recorder scatters files through whichever repo launched it.

### Session Trace

- A new trace may bind before its transcript exists because Claude's first hook precedes file creation; it tails the vendor transcript itself on the pure tail core and never a shared tail source, because one shared cursor and slot table leak one lane's lifecycle into the other; hook bodies are never the source, since they cap at 64 KB and carry no thinking or skill body (`server/core/trace-tail-core.ts`, `server/trace/trace-transcript-drain.ts`).
- A trace file is keyed by Glimmervoid session UUID under `~/.glimmervoid/traces`, never by project name, because a recording keyed by project name cannot answer what one terminal did (`server/trace/trace-record-store.ts`).
- Trace bodies cross any authenticated control socket only on explicit request, never as a push, because a paired remote client can already type into the terminal and read the transcript file itself, so a refusal here protects nothing.
- Subagent transcripts are tailed by a per-path offset kept in the checkpoint, committed only at a complete line, and recovery never resumes at zero for a non-empty trace: an early return on a seen path lost every record a resumed subagent appended, and a lost checkpoint once replayed a whole transcript.
