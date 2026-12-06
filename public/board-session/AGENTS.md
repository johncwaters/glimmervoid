<!-- Parent: ../AGENTS.md -->

# board-session

## Purpose
Studio: the board-first way to work with agents on a repo's code map. Chat is a separate surface; Studio never reuses Chat's log layout.

## Key Files

| File | Description |
|------|-------------|
| `board-session-view.ts` | The Studio tab: repo chip, trace watches per repo session, seated as a guest on the shared Boards host |
| `presence-core.ts` | Which repo paths each session (and its subagents) reads, names and edits this turn |
| `AgentMarks.tsx` / `agent-marks-core.ts` | Every Studio agent as a mark in the host's world layer, travelling the laid-out wires (the tile store's `wireGraph`, built once per layout) to the box it works on, plus the tint on boxes working or waiting agents touch |
| `Inspector.tsx` / `inspector-core.ts` | The one inspector panel for the picked agent (mark or branch step card): state, parent, children, files, messages, waits and the agent menu, fixed over the map so opening it shifts nothing |
| `AgentWaits.tsx` / `agent-waits-core.ts` | Chat's waits (questions, permissions and limits) rendered per agent inside the inspector, dispatching approval decisions through `public/state/actions/`; a refused one goes back through the send's own way back in `public/chat/chat-waits.ts`, with what was typed |
| `Dock.tsx` / `dock-core.ts` | The message bar (Chat's composer) and the folded log of prompts and replies, as a Solid 2 island over a pure core |

## Invariants

### Studio
- Studio is its own place, not a view of Focus: its sessions (the one Orchestrator, marked `isStudioMain`, and its branches, marked by a `parent` link with a box; `isStudioSession` in `studio-target.ts`) never show in Focus rows, and Focus sessions never show in Studio, because the operator found one shared pool confusing. Studio reuses shared components (board host, add-session picker, status icon) rather than copying them.
- Studio shows every Studio repo at once on the one map board, each in its own area: there is no repo to pick, and the inspector, which belongs to no repo, stays fixed while the map pans.
- An area with no branch folds to its repo card. The board's own stack click opens it as a peek (`codemap-folder-set` on the area frame), and a peek ending never folds an area that has a branch.
- Studio sessions stay out of Focus's attention tally as well as its rows, so the tab title and phone dot never count a session no list shows.
- The browser names a repo only by a box on its area, and a new repo only through `add-session` with `studio`, never by a bare path, because the server must resolve every path it acts on (trust boundary). That same request is the one way a repo's branch agent is set.
- Studio's repos are the stored Studio repo list, one map area each; `add-session` with `studio` adds the repo and wakes or creates the one Orchestrator (decided in `server/core/studio-main-core.ts`). It runs in a Studio home outside every repo, so a sandboxed Orchestrator reads every repo and can write none.
- Studio agent behavior lives in `mcp/core/studio-playbook.ts`, one entry per behavior and role, so changing how Studio agents work is editing an entry there, never adding prose to other instructions.
- `server/board-session/studio-migration.ts` moves every per-repo main under the one Orchestrator and runs `migrateStudioToAcp` at start. Both stay synchronous and ahead of `sessionRegistry.initialize()`, because a session's parent link and driver are fixed when the session is built; `migrateStudioToAcp` migrates pre-ACP Studio sessions onto ACP in one write (preserving `resumeSessionId` with a one-shot fresh-session fallback if `session/load` fails) and leaves any Studio project whose agent has no ACP row stopped with one trace notice and its `agent` unchanged rather than switching agents or falling back to PTY (pinned by the Studio migration test).
- Every Studio session (Orchestrator and branches) runs on the ACP driver only through `decideSessionDriver` in `session/core/session-driver-core.ts`, never PTY, while Focus keeps PTY: Studio needs structured events without terminal scraping. The Studio picker queries `list-agents` with `driver: 'acp'` to offer only built-in and `config.acpAgents` rows, and spawning a non-ACP agent in Studio is refused (pinned by the Studio ACP driver test).
- No Studio code path (`public/board-session/`, `server/board-session/`, `mcp/core/studio-playbook.ts`) names, shows, or waits on a terminal: a failed agent shows in its inspector and keeps the Orchestrator dock log open, and an expired login is signed in outside Glimmervoid (pinned by the Studio no-terminal gate and the board-session browser harness).
- Whether a branch's work has landed is `isBranchWorkLanded` in `server/board-session/landed-branches.ts`: nothing uncommitted and no commit ahead of its repo's integration branch. Self-close and the close refusal both read it, and nothing is stored, so neither can go stale. A branch closes itself only after it was seen settled with unlanded work, so one that asked or planned first keeps its session.
- The log keeps prompts and replies only; tool, skill, subagent and workflow activity shows in the branch inspector, agent marks and the Orchestrator's one activity line closing the log, never as log rows.
- Agents show work by moving their mark, never by moving or scaling a box or by a looping box effect: the operator rejected box bounce and endless glows as noise. A box shows work only through its tint, and each agent's moves queue with the whole chain capped at `CHAIN_MAX_MS` so bursts of file events never leave a mark seconds behind (`agent-marks-core.ts`, pinned by the board-session browser harness).
- A Director answer to a board ask stands only when `parseTriage` (`server/core/director-core.ts`) finds it risk-free by `isRiskyAsk`, one of the ask's own options, and citing an operator answer, memory key or step it was given: the question text is untrusted, so a prompt rule alone could be talked past.
- The log keeps its compact height: answers belong on the board (the board-first playbook entry) and the director trims what reaches chat, because a log that grows covers the map the operator works on.
- Codemap elements are generated, so folder stacking changes only through `codemap-folder-set`, never by setting a frame's `collapsed`.
- Studio draws its map through the shared Boards host (`mountBoardHost`, `showBoardBeside` with a `BoardHostGuest`), never a canvas of its own, so every board behavior reaches Studio and Boards alike; new board behavior goes in `public/whiteboard/`.
- The open log's background stays slightly translucent: Chrome treats an opaque scroller's scrolled-off rows as covering the board canvas, which then stops drawing above the log.
- Any new view under `public/board-session/` is a Solid 2 `.tsx` island following the Solid 2 Components conventions in `public/AGENTS.md` (one function per `.tsx` file, pure `*-core.ts` beside it, mounted through `public/ui/island.ts`, reading stores via `public/ui/store-signal.ts`), so new Studio surfaces do not add imperative DOM to convert later (pinned by the solid-views and solid-2-only gates).
