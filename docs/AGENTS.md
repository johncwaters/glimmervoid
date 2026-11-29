<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-06-10 | Updated: 2026-09-26 -->

# docs

## Purpose
Design documents, postmortems, and operator guides. Background reading for why the architecture is the way it is; not loaded by any code.

## Key Files

| File | Description |
|------|-------------|
| `postmortem-terminal-detection.md` | Postmortem of the content-scraping detection era; rationale for the structural-signal rewrite and the signal x state matrix |
| `distribution.md` | How Glimmervoid ships: standalone binaries built by `release.yml` from a release tag, the end of the npm package, the release steps, the update check, and which test or workflow enforces each claim |
| `testing-cli.md` | Manual CLI checks to run before a release (`--help`, `--version`, `--port`, `--config`, `doctor`, `pair`, tarball, global install); its `--help` block and every command it names are pinned by the cli-docs gate |
| `configuration.md` | GENERATED config and environment reference (`npm run docs:config`, `scripts/generate-config-docs.ts`); never edit by hand, the config-docs gate fails on drift |
| `packs-reference.md` | GENERATED pack author reference: pack.json, panel bridge, panel actions, prFlows command output, `glimmervoid packs` (`npm run docs:packs`, `scripts/generate-packs-docs.ts`); never edit by hand, the example-packs gate fails on drift |
| `packs.md` | Why packs work as they do: approval by fingerprint, the trust boundary, pack sources |
| `measurement-server-runtime.md` | 2026-11 profile of the live server and Node/Bun/allocator comparison; the cost is the usage scanner's full transcript rescan on every start, not the runtime |
| `search-builds-the-view.md` | Unbuilt product outline: a search bar that composes UI from premade components with json-render and Jev; run `/specifying` on it before building |
| `troubleshooting.md` | Install and startup failures: PATH, node-pty under npm 12's install-script policy, port and bind refusals, the legacy `github:` install |
| `acp-spike-2026-11.md` | 2026-11 ACP spike verdict, results table and launch commands for Claude Code, Codex and Antigravity (`harness/acp-spike/`) |
| `packs-gap-2026-11.md` | 2026-11 packs capability gap report for Community and Team Review against current pack APIs |
| `packs-ui-2026.md` | 2026-11 report on making a pack panel look native: one stylesheet of the primitive layers and tokens against a custom-element kit, with measured sizes and sandbox behaviour; recommends the stylesheet |

## For AI Agents

### Working In This Directory
- Docs are historical context: when a doc conflicts with `AGENTS.md` or the code, the code and `AGENTS.md` win.
- Keep the no-dash/no-emoji house style in any new doc.
- Detection work should cite `postmortem-terminal-detection.md` rather than restating it.

### Testing Requirements
- A setting, config key or `GLIMMERVOID_*` variable change means rerunning `npm run docs:config`.
- A pack contract, its `.describe()` text or the `packs` CLI spec change means rerunning `npm run docs:packs`.
- A CLI command named in these docs or the README must exist in `--help`.

## Dependencies

### Internal
- Referenced by `AGENTS.md` and code comments (notably detection and spawn-gate modules).

<!-- MANUAL: Any manually added notes below this line are preserved on regeneration -->
