# server/lanes

Lane spawning: the ephemeral judge lanes and the interactive work lane, with their logging and status.

## Key Files

| File | Rule |
|------|------|
| `lane-spawn.ts` | Ephemeral lane spawn on the lane-permissions seam; a lane with a hook router refuses to start without the Sane YOLO hook, and every lane takes its GitHub and web posture from `laneAccess` |
| `work-lane.ts` | Reads the git folders of a lane's own checkout |
| `lane-mcp.ts` | Read-only PostHog MCP posture shared by both lane spawn chokepoints |

## For AI Agents

- Lane shape: pure rules in a core, deps injected into an IO-free poller, a thin wiring shell owning the timers.

## Invariants

Each entry is a rule, its why, and where it is pinned. Mechanism lives in the code.

### Ephemeral Lane Write Boundaries

- THE boundary is `defaultMode: acceptEdits` plus a throwaway cwd holding only the result file. Four plausible spellings fail SILENTLY, so every clause below comes from live probes recorded in `server/lanes/core/lane-permissions-core.ts`.
- Team PR review copies into the local store under the Glimmervoid home instead, never a git repository: those repos may be the team's.
- No lane may grant a bare `Write` allow, which unbounds the writes, and nothing narrower grants the tool.
- A PATH DENY is not a write boundary: probed with a bare `Write` allow present, both spellings let the write through, and a rule that looks like a boundary and is not is worse than none.
- No lane may deny bare `Read`, `Write`, `Glob` or `Grep`: a bare `Read` deny refuses the Write tool, mutually exclusive with a result-file contract.
- The mode is set in the lane's managed settings file, overriding the operator's own, or `defaultMode: auto` leaves a classifier deciding these writes instead of a rule.
- A lane prompt is written in its throwaway cwd and invoked by a constant bootstrap argument, since a Windows `.cmd` shim re-parses argv through `cmd.exe` (`server/core/workflows-core.ts`).

### Lane PostHog MCP

- A lane reaches PostHog only through the operator's own `mcp.posthog.com` server entry copied unchanged, since any URL or header change loses its stored OAuth login, and only behind the `posthogReadGate` hook tool.
- Claude Code, Codex and Kimi Code all run a tool when a PreToolUse hook crashes, so the gate exits 2 on any error and `lane-mcp.ts` drops PostHog when its self-test does not deny a known write.
- The `mcp__<name>__exec` allow rule rides in the same settings file as the gate hook, so a failed hook injection drops the permission with it; PostHog needs a hook router for that reason.
- Codex skips hooks passed with `-c` unless launched with `--dangerously-bypass-hook-trust`, and it fired PreToolUse on MCP calls only from 0.165.0 on, so its PostHog approval arg comes out of hook injection only beside the trusted gate on such a Codex; anywhere else a call still needs approval.
- Kimi Code runs MCP calls in `-p` with no approval, so a Kimi Code lane reaches PostHog only through a per-lane generated home (`prepareScratchAgentHome`) whose `mcp.json` holds only the PostHog entry and whose `config.toml` adds the gate hook, and only for a server name Kimi Code keeps unchanged in its tool names (no `__`, 64 characters), or its hook matcher never fires.
- `laneAccess` is the one GitHub and web posture: open only on Claude Code with the operator's read token, since only Claude Code enforces the permission rules that are the boundary, granting gh's read commands and `gh api` one by one so a command nobody listed is refused, with the token's read-only scope the only thing that stops a write through `gh api`, and its proxy env refuses every host off the fetch list because `gh api <url>` and `--hostname` otherwise reach any host (probed 2026-11-03).
- Pack workers (`server/packs/pack-worker.ts`) get no MCP server and no posture of their own, only the closed lane or the team review spawn, because the approval screen promises the operator exactly that reach; a third posture or a tool list in `pack.json` breaks the promise.
- Known gap, accepted by the operator 2026-10-29: lanes run with no network sandbox, so a lane that keeps a general shell can reach PostHog around the gate; closing it needs a loopback relay, not a gate change.
