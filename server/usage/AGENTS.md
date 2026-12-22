# server/usage

Usage tracking: local transcript scans priced against list price, with lane attribution and budgets.

## Invariants

Each entry is a rule, its why, and where it is pinned. Mechanism lives in the code.

### Usage Tracking

- Costs are estimates against list price, not bills, over local transcripts only. Budgets evaluate on a COMPLETE scan pass, or after three consecutive io-failed passes since an undercount can only delay a pause, and only a complete or an incremental io-failed pass over every root writes the warehouse (a nudge's scoped pass leaves it to the next full one, since the write rebuilds the report over every entry): a byte-limited pass, or an io-failed pass that already reset the store, would store an undercount as durable truth. State files are quarantined beside the original when corrupt and never rewritten while unreadable (`server/json-file.ts`).
- The warehouse exists because Claude Code deletes transcripts after about 30 days; it extends the DAILY series only. Live wins inside live coverage, history fills in only behind it and is labelled: a day Glimmervoid remembers is a different claim from one it can still see.
- Lane attribution is EXACT, never inferred: a session counts only because Glimmervoid recorded spawning it, everything else is `other`. Guessing from a cwd would mis-bill a lane.
- The ledger (`usage-lanes.json`) is keyed by a VENDOR-NAMESPACED composite `<vendor>:<sessionId>`, the same shape the scanner's dedup uses, so a codex id cannot collide with a claude one now that Glimmervoid supervises both; a pre-M5 file keyed `claudeSessionId` round-trips as vendor `claude`. It is written from the `claude-session-id` event (name kept for wire/back-compat; payload now carries `{ vendor, sessionId }`, `vendor` from the session's adapter `usageVendor`).
- Wire-unit traps, normalized once in `public/usage/usage-view-core.ts`: `scan.dirs` is an ARRAY, not a count; face-value reads fail silently. Today is the SERVER's day, or a viewer in another zone reads the wrong bucket.
- The scan snapshot (`usage-scan-snapshot.json`) is a cache, never truth: any change to code that shapes ingested entries must bump `SCAN_SNAPSHOT_INGEST_DIGEST`, or a restart keeps entries the new code would not produce; the ingest digest gate test fails and prints the new value.
- Claude Code and Antigravity redraw an idle session's status line with its old numbers, a reset drops a window and `/clear` sets the cost back to 0, so a post that shows no new activity and repeats that session's last windows never becomes a reading (`server/usage/plan-limit-readings.ts`); taking arrival time as freshness let idle sessions overwrite newer limits.
- The statusLine relay MUST chain the operator's own, since a per-session settings file REPLACES the global one and would delete their HUD; its POST is abandoned quickly to add no latency. The reply stays plain `{ ok, reason }`: telemetry must never become an injection point.
