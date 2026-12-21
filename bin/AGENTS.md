# bin

## Purpose
The CLI entry point for Glimmervoid, shipped inside the standalone binary (see `../docs/distribution.md`).

## Key Files

| File | Description |
|------|-------------|
| `glimmervoid.ts` | Launcher: parses flags, sets env vars, dispatches the CLI-only commands listed by `--help`, then boots the server; a new command also goes into the `--help` text, which the cli-docs gate checks the docs against |
| `binary-main.ts` | Entry of the standalone binary |
| `glimmervoid-relay.ts` | The `glimmervoid-relay` bin |
| `path-doctor.ts` | Pure PATH helpers shared by `glimmervoid doctor` and the post-install PATH notice |

## For AI Agents

### Working In This Directory
- Logic belongs in `server/`; bin only parses and dispatches.
- `package.json` `bin` points at the BUILT CLI under `dist/`, so a new local import rides the bundle and needs no `files` entry; the packaged-install job in `.github/workflows/test.yml` is the gate.
