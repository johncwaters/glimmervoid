# assets

## Purpose
Repo-level static assets, served as Vite's `publicDir`. Third-party licences ship beside what they cover: fonts in `fonts/`, plus `octicons-LICENSE.txt` (Octicons paths in `public/github/pr-status-icon.ts`), `mediapipe-LICENSE.txt` (hand model in `public/gestures/`), `lucide-LICENSE.txt` and `lobe-icons-LICENSE.txt`. The tape deck sounds in `public/interface-sound/` are cut from Freesound recordings 423870 and 423874 by albertomarun (keys), 403247 by Nekkowe (switches) and 450524 and 450525 by kyles (door), all CC0 with no licence file needed.

## Subdirectories

| Directory | Purpose |
|-----------|---------|
| `fonts/` | Font licences, shipped to `dist/` through publicDir because the OFL requires the licence to travel with the faces, which live in `public/fonts/` so Vite hashes them (gated) |
| `app-icons/` | App and home screen icons, named by `manifest.webmanifest` beside this file |
| `pictures/` | Screenshots and demo media for README/docs (`glimmervoid-demo.gif` README hero, replayed by `npm run site:capture`) |
