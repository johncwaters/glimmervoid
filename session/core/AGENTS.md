# session/core

## Purpose
Pure cores seam-extracted from the Session class in `session/sessions.ts`: no fs, no git, no async, no Session import.

## Key Files

| File | Description |
|------|-------------|
| `state-machine.ts`, `status-mapper.ts` | Lifecycle tables (states in `shared/states.ts`) and the signal-to-event decision |
| `gate-release.ts` | The ONE judge of whether a gate-held `ready` may complete the card; a newer non-ready signal cancels the hold by sequence, not clock |
| `session-routes.ts` | The one supervision line and the role rules for `push`, `spawn`, `attention` and `edit`. The server's refusals and `glimmervoid limits` both read these rules, so a rule written anywhere else lets help promise a command the server refuses; detail belongs in `glimmervoid --help`, never the line |

## For AI Agents

### Working In This Directory
- If a change needs IO, it belongs in the shell that calls the core, not here.
- Tracker modules (`agent-tracker.ts`, `wakeup-tracker.ts`) mutate the passed Map and return whether the set changed; follow that shape for any new tracker.
- Strings destined for the cmd.exe shim spawn path must avoid embedded double quotes.
