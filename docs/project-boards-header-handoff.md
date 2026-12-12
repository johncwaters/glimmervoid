# Project Boards in Focus Header: Handoff for U2

Challenged design spec: `docs/project-boards-header-spec.json` (`CHALLENGE: 1 kept, 2 shrunk, 0 cut`).

## Landed in U1 (this commit)

- Persisted `Board.archivedAt: number | null` (default `null`) in `shared/contracts/whiteboard.ts` and `shared/contracts/whiteboard-ops-core.ts`.
- `isBoardArchived` in `server/core/whiteboard-store-core.ts` treats `archivedAt !== null` as archived ahead of the 30-day idle check.
- `extraProjectBoardIdsToArchive` + `archiveExtraProjectBoards` in `server/whiteboard/whiteboard-wiring.ts` keeps the most recently changed active non-Studio board per project on load and after `fileUnfiledBoards()`, archiving extras (never deleting).
- Removed `wantsOwnBoard` (`ownBoardProjectKeysBySessionId` / `saveLeaveOf`).
- Enforced one active non-Studio board per project across `joinProjectBoard`, `createBoardFor`, `handleOperator.create(title, project)`, `importBoardFile`, and `adoptIfUnfiled`; Studio code-map boards stay separate.
- `whiteboard-create` control message (`shared/contracts/control/whiteboard-messages.ts`, `server/control/handlers/whiteboard-handlers.ts`, `public/whiteboard/board-store.ts`) accepts optional `project`.
- Updated `tests/whiteboard-agent.test.ts` (65/65 passing).

## Remaining Work: U2

1. **Project header board toggle** (`public/focus-view/RosterGroupHeader.tsx`, `public/focus-view/focus-rail-core.ts`, `public/focus-view/rail-groups.css`):
   - Show a board toggle button on every Focus rail project header (after `.session-group-rule`, before the add button). Keep it optional (`onToggleBoard?: ...`) so `public/phone/BoardScreen.tsx` is unaffected.
   - Reuse `OutlineIconButton` from `public/ui/Button.tsx` (with `states={['idle', 'active']}`, `state={isBoardOpen ? 'active' : 'idle'}`, `label="Project board"`, board icon, `action="toggle-group-board"`, `size="small"`). Button label never carries counts or state; `aria-pressed` communicates open state.
   - Pressing when closed: if the project has no active board yet, create one with `createBoard(label, projectPath)` and open it. If a session of that project is focused, open via `openOperatorSplit` (`public/focus-view/focus-view.ts:535`); otherwise open alone via `centerBoard` (`public/focus-view/focus-view.ts:978`).
   - Pressing when open (or using the board pane hide control): close the split or clear `centeredBoardId` and restore the focused session.
   - A project with a board and no sessions still gets a header.
   - Keep `foldPressedGroupKey` in `focus-rail-core.ts` ignoring clicks on `[data-action="toggle-group-board"]`.
   - Per the scale challenge verdict: index each project's single active board on snapshot in `public/whiteboard/board-store.ts` (beside `boardsBySessionId`) so `refreshFocusRoster` does O(P) lookups instead of sorting all boards on every refresh.
2. **Remove session-attached board UI from Focus rail** (`public/whiteboard/board-chips.ts`, `public/app.ts`, `public/focus-view/FocusRail.tsx`, `public/focus-view/focus-rail-core.ts`, `public/focus-view/focus-view.ts`, `public/focus-view/focus-rail.css`):
   - Remove `sessionRowBoardSignals` from `public/whiteboard/board-chips.ts` and its registration at `public/app.ts:65` (keep `openBoardForSession`, which phone and `terminal-link-popup.ts` still use).
   - Remove the split board member line in rail rows (`railSplitOf` omits `board`).
   - Remove board rows and `ARCHIVED_BOARDS_ITEM` from `FocusRail.tsx` and `focus-rail-core.ts` (keep `.focus-board-archive*` CSS and `boardsOfProject` / `boardRowOf` for `public/phone/BoardScreen.tsx`).
   - Remove `splitNewConnections` auto-split (`public/focus-view/roster-groups-core.ts:207`, `public/focus-view/focus-view.ts:290`).
3. **Retire `boardsOffSessions`** (no shims):
   - Delete from `public/focus-view/focus-view.ts`, `public/focus-view/roster-groups-core.ts`, `shared/contracts/browser-config.ts`, `server/config-store.ts`, `server/config/config-defaults.ts`, `server/core/forget-session-core.ts`, `shared/settings/file-only-settings.ts`, and `harness/browser/rail-parity.ts`.
4. **Polish and verification**:
   - Add an `## [Unreleased]` entry in `CHANGELOG.md`.
   - Zero layout shift; no `useEffect`, no `else`, minimal comments, no literal em dash / en dash / ellipsis / emoji.
   - Never restart the running glimmervoid server.
   - Show before and after pictures of the Focus rail in the Display pane.
   - Run `npm run typecheck`, `npm run test:covering`, and `node --test tests/gates/ui-primitives.test.ts`.
   - Delete `docs/project-boards-header-spec.json` and `docs/project-boards-header-handoff.md` once U2 lands if they are no longer needed.
