# scripts

## Purpose
Maintainer scripts for cutting a release, validating the install tarball and generating docs. A release tag's standalone binaries are built and published by `.github/workflows/release.yml`, never from a local machine.

## Key Files

| File | Description |
|------|-------------|
| `release.ts` | Release pipeline: pushes to GitHub, tags, creates the draft GitHub release; the tag push triggers the binary build in CI. Run as `npm run release` |
| `generate-config-docs.ts` | Renders `../docs/configuration.md` (`npm run docs:config`); the config-docs gate fails on drift or an undocumented `GLIMMERVOID_*` read |
| `generate-packs-docs.ts` | Renders `../docs/packs-reference.md` (`npm run docs:packs`); the example-packs gate fails on drift |
| `generate-animal-sprites.ts` | Renders the flying animals' pixel sources in `../public/animals/` to PNGs (`npm run animals:build`); the animal-sprites gate fails on a stale PNG |
| `build.mjs`, `prepare-build.js`, `postinstall.mjs` | Stay plain `.js`: npm runs them INSIDE `node_modules` on a git install, where Node refuses type stripping |
| `postinstall-path-check.ts` | The PATH notice itself, bundled to `dist/` and reached through `postinstall.mjs` |
