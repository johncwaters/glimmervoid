# docs

## Purpose
Design records, a postmortem, and operator guides: why the architecture is the way it is. Gates read several of them (below), so a doc a gate reads is trimmed, never deleted.

## Key Files

| File | Description |
|------|-------------|
| `postmortem-terminal-detection.md` | Postmortem of the content-scraping detection era; rationale for the structural-signal rewrite |
| `distribution.md` | How Glimmervoid ships: standalone binaries built by `release.yml` from a release tag, the release steps, the update check, and which test or workflow enforces each claim |
| `testing-cli.md` | Manual CLI checks to run before a release; its `--help` block and every command it names are pinned by the cli-docs gate |
| `configuration.md` | GENERATED config and environment reference (`npm run docs:config`, `scripts/generate-config-docs.ts`); never edit by hand, the config-docs gate fails on drift |
| `packs-reference.md` | GENERATED pack author reference (`npm run docs:packs`, `scripts/generate-packs-docs.ts`); never edit by hand, the example-packs gate fails on drift |
| `packs.md` | Why packs work as they do: approval by fingerprint, the trust boundary, pack sources, the panel look |
| `troubleshooting.md` | Install and startup failures: PATH, node-pty in a source checkout, port and bind refusals |

## For AI Agents

### Working In This Directory
- When a doc conflicts with `AGENTS.md` or the code, the code and `AGENTS.md` win.
- A dated report whose decision shipped or was dropped is deleted, with any still-true line moved to the AGENTS.md nearest its code.
- Detection work cites `postmortem-terminal-detection.md` rather than restating it.

### Testing Requirements
- The cli-docs gate reads `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `troubleshooting.md`, `testing-cli.md` and `distribution.md`: a CLI command they name must exist in `--help`.
- A setting, config key or `GLIMMERVOID_*` variable change means rerunning `npm run docs:config`.
- A pack contract, its `.describe()` text or the `packs` CLI spec change means rerunning `npm run docs:packs`.
