# shared

## Purpose
TypeScript ESM modules used by BOTH the server and the browser bundle. The server imports them by relative `.ts` path; the browser through the `#shared/*` package imports map.

## Key Files

| File | Description |
|------|-------------|
| `state-icons.ts` | The status icon each state shows and its SVG shapes, shared by the dashboard and the site |
| `brand-mark.ts` | The brand mark's geometry and colors (corner brackets around a diamond light), shared by the favicon, the loading screen and the site nav |
| `states.ts` | Session states plus BADGE_LABELS and the KILLABLE / RESTARTABLE / MERGEABLE_LIVE state sets |
| `notification-states.ts` | Notification lifecycle states and their transition table |
| `paths.ts` | Pure path helpers, safe for cores: `safePathSegment` (the Windows-legal single path segment a session id or name is sanitized into) |
| `session-naming.ts` | Pure auto-name rules shared by the dashboard and the task title refiner |
| `canonical-paths.ts` | SERVER-ONLY (requires `node:fs`, never import it into a core or the browser bundle): `canonicalizePath`, the one spelling every producer agrees on |

## For AI Agents

### Working In This Directory
- Not everything here is browser-safe: `canonical-paths.ts` touches the filesystem and is consumed only by server code.
- Any path handed to `fs.watch` goes through `canonicalizePath` first (gated): libuv asserts each event filename starts with the watched dir, so an 8.3 short path (a CI runner's `C:\Users\RUNNER~1\...` %TEMP%) ABORTS the process from native code, past every try/catch.
