# session-card

## Purpose
Session card modules. Each session renders as one card owning one xterm.js terminal; these modules cover card DOM, terminal wiring, lifecycle/state application, naming, the shared tick, and the WebGL context pool.

## Key Files

| File | Description |
|------|-------------|
| `card-registry.ts` | Shared state owner: `sessionUIs` Map + `container` DOM singleton |
| `lifecycle.ts` | `createSessionCard`, `removeSessionCard`, `applyState`, the tab title count over `../attention-core.ts` counts |
| `agent-core.ts` | Pure `decideAgentPicker` and `decideAgentAvailability`: which agents the spawn picker offers and whether any can spawn |
| `SessionCard.tsx` | Card builder, badges |
| `session-menu.ts` / `session-menu-core.ts` / `SessionMenu.tsx` | The card's actions menu: item effects and facts; pure item list; the Solid view |
| `card-actions.ts`, `card-titles.ts`, `card-debug.ts` | Session action send with its status line; inline title and rename editing; debug mode and the debug overlay |
| `terminal.ts` | Terminal shell: IO wiring, setup on demand, wake-check input hold, viewer API |
| `terminal-setup.ts` | xterm.js setup and key handling (consults `../shortcuts-core.ts` for which shortcuts bubble) |
| `terminal-data-socket.ts` | Data WebSocket: prewarm, connect, reconnect, output flow, link state, scroll restore |
| `terminal-input.ts`, `terminal-notices.ts` | Input queue and phone soft-keyboard takeover; notices and OSC-52 clipboard |
| `grid-core.ts` | Pure `decideGridActions` (resize, claim, unview, follower flag; a non-finite or non-positive proposal claims nothing, and an unengaged document claims nothing) plus `decideGridEngagementEdge` (none, resync or rebid on a focus/visibility edge) and `readDataFrame` (text bytes versus a binary `pty-size` frame, first frame of a connection is the attach) |
| `ime-core.ts` | Pure soft-keyboard edit to terminal bytes: shared-prefix diff of xterm's helper textarea, plus the inputType/keydown predicates the takeover in `terminal-input.ts` gates on |
| `activity.ts` | Working-session heartbeat from output ARRIVAL timing only (no content reads); paints liveness/quiet on the Focus rail pill |
| `session-tick.ts` | Shared 1s tick: working-heartbeat poll and tick subscribers (rail and phone elapsed clocks); no per-session timers |
| `naming.ts` | Session name suggestion over `shared/session-naming.ts` |
| `webgl-pool.ts` / `webgl-core.ts` | WebGL context pool with LRU cap; pure core: `pickEvictionVictims` |
| `modal.ts` | Shared modal overlay scaffold (overlay, Escape-to-close, backdrop click, opener refocus) plus `openConfirmDialog`, THE confirm prompt every destructive action uses. It lives here, not in `dialogs.ts`, because `SessionCard.tsx` may not import that file |

## For AI Agents

### Working In This Directory
- `activity.ts` may use byte-arrival TIMING, never byte CONTENT.
- One xterm per session; the Focus view re-parents the card node, so never assume a fixed parent container.
- The pty holds one grid and the newest claimant wins, so a viewer bids only while its own document is focused and visible, checked when the claim is SENT, and every active viewer re-syncs on its engagement edge, dropping its stored claim only when it is following; without all of that a background tab steals the phone's grid on any resize, reattach or settle that outlives its focus, and the phone can never win it back.
- A claim is decided whatever the engagement, remembered as owed when the send is refused, and retried on every engagement edge, socket open and sync, because Android Chrome lies about `document.hasFocus()` around soft-keyboard transitions: dropping the claim silently left the phone following the pty's 80x24 default forever. Focus inside the card counts as engagement for the same reason, but only until a window blur and again from the next focus landing in it, because `document.activeElement` survives an alt-tab and a merely visible desktop tab must never bid (harness `blurred-viewer-never-steals`).
- A phone layout bids on visibility alone, because Android Chrome reports no window focus across a soft-keyboard transition and the phone was stranded at the keyboard-open grid forever (harness `keyboard-down-after-window-blur`); a backgrounded phone is hidden, so the hidden check is what keeps it from stealing (harness `hidden-phone-never-steals`), and `blurred-viewer-never-steals` is pinned to the desktop companion it was written for.
- While `html[data-keyboard="open"]` is active and a viewer's pre-keyboard claim already matches the proposed `cols` with more rows than the shrunk viewport, `decideGridActions` retains that claim (including across reconnects and engagement rebids) instead of shrinking the PTY: shrinking and re-expanding rows on every soft-keyboard toggle triggers server `SIGWINCH` redraw flashes in agent TUIs even though column width never changed. CSS keeps `.terminal-wrap` as `overflow: clip` (so `position: absolute` overlays and `selection-mirror.ts` stay aligned) and pans `.xterm` via `--terminal-pan-y` (`transform: translateY`), `touch-scroll.ts` pans before xterm scrollback while suppressing wheel-induced snap-back, and `panTerminalToCursor` keeps the active cursor (or lowest non-blank row when cursor is hidden) visible above the key strip.
- WebGL contexts are a scarce resource: always acquire through `webgl-pool.ts`.
- A WebGL addon attached while the card had no layout box is rebuilt on the card's first reveal, because xterm writes a cell's glyph vertices only when the render model shows that cell changing, so a renderer that latched a hidden box leaves most cells blank until their content happens to change (`shouldReloadWebgl`).
- No per-session `setInterval`: ride `session-tick.ts`.
- State is applied via `applyState` + `[data-state]` CSS; do not hand-toggle state classes.

## Dependencies

### Internal
- `../control-ws.ts`, `../render-scheduler.ts`, `../theme.ts`, `../form-factor.ts`, `../shortcuts-core.ts`, `#shared/states.ts`

### External
- `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl`
