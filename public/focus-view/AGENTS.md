# focus-view

## Purpose
The Focus view: a watch-and-steer layout with a persistent left roster rail (one pill per session, grouped by project) and a single large center holding the focused session's re-parented card. Attention (WAITING, fresh COMPLETE) is carried in place by pill treatment and the Cmd/Alt+J jump; pills never reorder on state change.

## Key Files

| File | Description |
|------|-------------|
| `focus-view.ts` | The DOM layout: rail, center re-parenting, attention header ("{n} NEED YOU, {n} FINISHED"), pill rendering |
| `../attention-core.ts` | Pure roster ordering (live before dormant, then the saved `sessionOrder`), urgency-ordered attention queue (`orderAttentionQueue`), and THE shared "needs you" rule (`needsAttention` / `countAttentionByKind` / `attentionSummaryText`) that both the rail head and the phone Board render |
| `roster-groups-core.ts` | Pure project grouping over an already-ordered roster; stable partition, groups A->Z by basename. Optional 3rd arg `namedGroupOf` puts a row in a named group instead of its project |

## For AI Agents

### Working In This Directory
- The stable-map rule is load-bearing: order is identity-based, never status-based. A state change must never reorder a pill or a group.
- Add a binding only to the catalog in `../shortcuts-core.ts`: the dispatch, the xterm pass-through and the help list all read it (dispatch in `../boot/shortcuts-dispatch.ts`), and it matches `KeyboardEvent.code` under Cmd (Mac) or Alt so Option-typed characters reach the terminal. Arrows and Page keys match `KeyboardEvent.key` instead, because an xrdp X server reports a wrong `code` for them.
- The center holds the REAL card (re-parented), not a copy; rail activity paints only on the pill, never on the centered terminal.
