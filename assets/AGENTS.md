<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-06-10 | Updated: 2026-07-31 -->

# assets

## Purpose
Repo-level static assets for documentation, served as Vite's `publicDir`. The only third-party media in this folder is the bundled CommitMono font, which ships with its SIL OFL licence beside it, plus `octicons-LICENSE.txt`, the MIT licence for the Octicons paths copied into `public/github/pr-status-icon.ts`, and `mediapipe-LICENSE.txt` for the hand model in `public/gestures/`. The tape deck sounds in `public/interface-sound/` are cut from Freesound recordings 423870 and 423874 by albertomarun (keys), 403247 by Nekkowe (switches) and 450524 and 450525 by kyles (door), all CC0 with no licence file needed. `public/interface-sound/next-session.wav` and the takes in `public/alert-sound-takes/` are our own, rendered from generated tones and noise; the other built-in alert sounds are synthesized in `public/alert-sound-core.ts`, and operator sounds are served from `<glimmervoid home>/sounds/` by `server/custom-sounds-routes.ts`.

## Subdirectories

| Directory | Purpose |
|-----------|---------|
| `fonts/` | `CommitMono-OFL.txt` and `IBMPlexSans-OFL.txt`, shipped to `dist/` through publicDir because the OFL requires the licence to travel with the faces, which live in `public/fonts/` so Vite hashes them |
| `pictures/` | Screenshots and demo media for README/docs (`glimmervoid-demo.gif` README hero: scripted sessions from `harness/site-capture/fixtures/demo-capture.json`, replayed through an actual Glimmervoid instance by `npm run site:capture`) |

<!-- MANUAL: Any manually added notes below this line are preserved on regeneration -->
