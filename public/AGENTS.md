<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-06-10 | Updated: 2026-07-02 -->

# public

## Purpose
The browser dashboard frontend: ES modules bundled by Vite (dev server with HMR on 5173, production build to `dist/`). Renders session cards with xterm.js terminals, primary views including Settings, a change reader, dialogs, themes, and notifications. ANSI is parsed in the browser for display and in the server keeper for attach, because raw bytes are only correct at the width that produced them.

## Key Files

| File | Description |
|------|-------------|
| `index.html` | Dashboard shell (Tailwind utility classes) |
| `app.ts` | Boot entry: the store wiring and the connect tail, calling one `boot/` module per surface in dependency order |
| `control-ws.ts` | Control WebSocket client: connection, reconnect, request/response |
| `reconnect-backoff.ts` | Pure `nextReconnectDelayMs(attempt, random)`: the ONE retry delay for both WS clients (500ms doubling to a 30s cap, jittered to 50-100%) |
| `dialogs.ts` | Add Session and investigation-report dialog factories |
| `external-link.ts` / `external-link-core.ts` | THE opener for every off-dashboard link: inside an editor's Electron browser view it asks the host (`POST /open-external`) because that view keeps every popup as an internal tab |
| `github/pr-status-icon.ts` / `github/pr-status-icon-core.ts` | THE pull request status icon set (Octicons, crisp only at their native 16px) and its help-page legend; separate from the agent status icons in `status-icon.ts` |
| `signal.ts` / `signal-core.ts` | THE small status badge (icon, tone, text) for session rows and the Pull requests dialog's rows, plus the one ranking that keeps two per line by urgency tier and folds the rest into +N. A new badge kind is a Signal with a tier, never a new chip style |
| `render-scheduler.ts` | Global xterm WRITE scheduler: callback-gated round-robin with per-frame budget |
| `notifications.ts` | Native Web Notifications (browser routes to Windows Action Center); replaces the server-side toast path |
| `notify-dedupe-core.ts` | Pure cross-tab claim (short-TTL localStorage) so exactly one open tab raises each notification |
| `alert-sound.ts` / `alert-sound-core.ts` | Alert sounds: rendered takes per kind of news and synthesized tones, plus the operator's own files from `GET /custom-sounds`; any id no longer present resolves to the default |
| `health-monitor.ts` | Footer panel rendering server memory/leak telemetry from `health-snapshot` messages |
| `settings/HooksPage.tsx` / `settings/hook-editor-state.ts` / `hooks-view-core.ts` | Settings Hooks page: operator Claude Code hooks (`request-hooks-report`, `save-hook`, `delete-hook`) over a pure core owning every string and draft rule |
| `trace-panel.ts` / `trace-view-core.ts` | Trace tab: one session's recorded trace paged over `session-trace`, over a pure core owning turn grouping and row labels |
| `theme.ts` | Theme definitions applied as CSS custom properties; terminal theme derived at runtime |
| `ui-prefs.ts` / `local-store.ts` | THE localStorage home for UI state (sound, theme, active view, rail width, Focus pane layout), over quota-safe wrappers. Each key is declared once in `ui-prefs.ts`'s `PREFS` table with its default and normalizer; the accessors are one line each |
| `shortcuts-core.ts` | Pure catalog of dashboard shortcuts matched by `KeyboardEvent.code` under Cmd (Mac) or Alt, plus the help list groups; `boot/shortcuts-dispatch.ts`, the xterm pass-through and the help list all read it |
| `shortcuts.ts` | DOM shell for `shortcuts-core.ts`: platform detection from the user agent, chords drawn through `ui/keycap.ts` |
| `form-factor-core.ts` | Pure `decideLayout({ coarse, narrowWidth })` -> `'phone' \| 'desktop'`: the one predicate choosing between the two first-class layouts |
| `form-factor.ts` | Its IO shell: evaluates the two media queries, stamps `<html data-layout>`, notifies subscribers on a live flip |
| `visible-viewport.ts` | Publishes the area above the soft keyboard as `--visible-height` and `--visible-top`, since iOS shrinks only the visual viewport; both layouts size from it on touch |
| `card-host.ts` | THE session-card re-parenting seam (`borrowCard` / `releaseCard`), one borrower per slot (`terminal`, `shell`) and a card in one slot at a time; shared by the Focus center and the phone Terminal screen |
| `session-actions.ts` | Shared session action entry points for dashboard surfaces |
| `ui/` | Shared UI primitives, one `.ts`/`.css` pair each, CSS in the `primitives` layer. `pressable.ts` is the ONLY creator of a `<button>`; action buttons use `button()` from `button.ts`, other pressables (rows, chips, toggles) `createPressable()`, a rule the ui-primitives gate enforces; a native dropdown is `select()` from `select.ts`. A trigger plus menu panel is `popupMenu()` from `popup-menu.ts`, items from its `buildMenuItem()` |
| `dom-helpers.ts` | `el()` DOM utility, `adoptElement()` / `releaseElement()` (move a live element and put it back), and the chrome the tab panels share: `buildPanelSection()` (class prefix parameterized, so the per-panel CSS is unchanged), `projectsOf()` and `isPanelHidden()` |
| `style.css` and the other `components` layer stylesheets | Fonts, root tokens and the brand lockup in `style.css`; component styles, `[data-state]` rules, animations and pseudo-elements in the files `tailwind.css` imports after it. Each is one contiguous run of the former single stylesheet, so the import order is the cascade order: moving an import reorders rules |
| `tailwind.css` | Tailwind v4 entry: `@theme` block mapping colors, fonts, radii, and the ordered import list of the `components` layer |
| `perf.html` / `perf-harness.ts` / `perf-corpus.ts` | Dev-only manual perf harness (K xterm terminals under dense ANSI load); never bundled into production |

## Subdirectories

| Directory | Purpose |
|-----------|---------|
| `boot/` | The boot surfaces, called from `app.ts` in this order: connection screen, session frames, message dispatch, banners, rail controls, hash routes, rail trays, view keys, layout switch, power menu, shortcut dispatch, viewer focus, client errors; plus `handlers/` (one control message handler group per surface, merged by the pure `boot/core/message-dispatch-core.ts`, which refuses a type two groups claim; the dispatch gate reads both wire ends the same way) |
| `session-card/` | Session card modules: terminal, lifecycle, DOM, naming, WebGL pool (see `session-card/AGENTS.md`) |
| `focus-view/` | Focus view: roster rail + centered card, attention queue (see `focus-view/AGENTS.md`) |
| `cassette-keys/` | The deck keys that switch views, with their click sound; the rail mounts them on desktop, the shell on phone |
| `phone/` | Phone layout: the Board (labelled Focus) and Terminal behind the deck keys, plus one screen per other view under More, rendered only under `[data-layout="phone"]` (see `phone/AGENTS.md`) |
| `plan/` | Safe markdown parsing and rendering for docs and board documents (see `plan/AGENTS.md`) |
| `review/` | Worktree review: `review-store.ts` owns per-session merge state and sends the merge, discard and diff control messages; the change reader and the Focus review bar only render it. `selection.ts` is the one source of the selected session |
| `usage/` | Usage tab: the Solid recorder view, its pure geometry and formatting core, and the frozen store |
| `github/` | GitHub views: my PRs, team review, the PR queue and status icons, and the shared polling retry text |
| `settings/` | Settings view: the DOM shell over the shared registry, pure search, hash, draft and phone-screen rules (`settings-link.ts` builds `#settings/` and `#settings?q=` links) |
| `radar/` | Radar panel: the DOM shell, its pure view core and the hold rules |
| `state/` | Client store core (`seq`, `ingest`, `define-collection`, `define-action`, `persist`) over Solid 2 stores and actions |

## For AI Agents

### Working In This Directory
- ESM only (this is the Vite side; the server is CJS), and every file under `public/` is `.ts`, checked strict by `tsconfig.public.json`. A `*-core` module is PURE (no DOM) and shared with node:test, so it runs under Node type stripping: keep it erasable, dependency-free, and give every relative import an explicit `.ts` extension.
- CSS convention: Tailwind utilities in `index.html`; semantic classes in the `components` layer stylesheets for JS-created DOM; state-driven styles via `[data-state]`; keyframes and pseudo-elements there too; theme tokens in `tailwind.css`.
- TWO first-class layouts, chosen by `form-factor-core.ts` and stamped on `<html data-layout>`. Phone styling keys off `[data-layout="phone"]`, never a `max-width` override of a desktop selector; a bare `max-width` block is only for content that must wrap in a narrow DESKTOP window. Neither layout duplicates the other's DOM: elements owning live state are re-parented (`adoptElement` / `card-host.ts`).
- All terminal writes go through `render-scheduler.ts`; never call `term.write` with unbounded data outside it.
- Use `id` (stable UUID) for any session keying; `name` is display only.
- New persistent UI state goes through `ui-prefs.ts`, not raw localStorage: add a key to its `PREFS` table and a one-line accessor pair, never a second load/mutate/save copy.
- A confirm prompt comes from `session-card/modal.ts` `openConfirmDialog`, never a hand-rolled overlay.
- Section heads, stat chips, `projectsOf` and `isPanelHidden` come from `dom-helpers.ts`; a new tab panel passes its class prefix rather than copying the builders.
- Client state rules are enforced by `tests/gates/state-*.test.ts`, and each failure message states the fix.
- Board authoring: the operator's board actions are pan, zoom, select, move, delete a selection, mark up, answer an ask and open a card; agents create and restyle elements through whiteboard ops. The operator annotates and agents author because two authoring paths compete and one author keeps the board model simple, enforced by the board-authoring gate.

### Solid 2 Components

- Solid 2 only: this repo uses Solid 2 (`solid-js`, `@solidjs/web`). Before writing or changing any `.tsx` component, read `node_modules/solid-js/CHEATSHEET.md` and `node_modules/solid-js/skills/solid-2.0/SKILL.md`; never write Solid from memory because training data targets 1.x whose subpaths, directives, and primitives do not exist in 2.0.
- One function per `.tsx` file, no classes: Solid components run once as plain setup functions, so classes add ceremony without lifecycle value.
- Pure core beside every component: put decisions in a `*-core.ts` beside the component (options in, attributes and state out) and keep `.tsx` to markup and wiring only, because Node type stripping does not load `.tsx` and pure logic must stay testable under `node:test`, enforced by the tsx-shape gate.
- Styling: use the existing semantic classes and `[data-state]` attributes, add no new stylesheet unless the component is new, write no inline `style=` attributes, and use Tailwind utilities only where `index.html` already uses them, so styling stays in the cascade layers without look drift.
- Islands and stores: mount every island through `public/ui/island.ts` so it disposes automatically when its host leaves the DOM, and read legacy dashboard stores through `public/ui/store-signal.ts` as read-only signals so `.tsx` components never open a socket or touch `localStorage` directly.
- New view files are `.tsx`: any new DOM-building view module under `public/` is a Solid 2 `.tsx` component on the conventions above, never a new imperative `.ts` view, so new UI does not grow the conversion backlog; the recorded imperative view list only shrinks, enforced by the solid-views gate.
- Existing views convert only through a U3.2 task: never convert an existing imperative view as a side effect of a fix and never leave a view living in both `.ts` and `.tsx` forms outside `public/ui/`; a file leaves the recorded imperative view ledger only when a conversion task replaces and deletes it (or deletes it outright), enforced by the solid-views gate.
- Never converted (decision 6): never add `.tsx` components inside the frozen features (Arena, Radar, Team Review, the usage store, celebration extras; the Usage view itself is unfrozen and Solid), the board renderer and paint worker under `public/whiteboard/`, or the xterm terminal, because frozen features take crash, data-loss and security fixes only and the hot rendering and terminal paths stay imperative, enforced by the solid-views gate.

### Testing Requirements
- DOM modules are verified manually via `npm run dev`.

### Common Patterns
- Pure-core (`*-core`) + DOM-wrapper pairs, mirroring the server's seam pattern.
- Control messages via `sendControlMsg` / `sendControlRequest`; state pushed from the server as snapshots and events.

## Dependencies

### Internal
- `#shared/*.ts` (the package imports map in `package.json`): shared modules imported directly and bundled by Vite; there is no generated twin
- `server/backend/backend.ts` - the WS endpoints this client speaks to

### External
- `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl` - bundled by Vite, browser only
- `tailwindcss` v4 via `@tailwindcss/vite`

<!-- MANUAL: Any manually added notes below this line are preserved on regeneration -->

## Invariants

Each entry is a rule, its why, and where it is pinned. Mechanism lives in the code.

### Dashboard Layouts

- Two first-class layouts, not one responsive shell. `decideLayout` needs a coarse pointer AND a narrow viewport: a narrowed desktop window keeps the three-panel IA, and a coarse-pointer tablet has room for it. All phone styling keys off `[data-layout="phone"]`.
- Nothing is duplicated; live elements are RE-PARENTED into the phone screens and back, a second copy meaning a second state pipeline for the same facts. The card-borrow seam holds one borrower per slot and moves a card out of the other slot, a session owning one xterm.
- The Board and the rail share name order, the project group header (`public/focus-view/RosterGroupHeader.tsx`) and the Needs you banner (`public/attention-banner.ts`), one source each so the two cannot drift. The "needs you" RULE lives once, in `public/attention-core.ts`.
- Touch scroll is ours because xterm 6.0.0 has no touch path at all. The alternate buffer re-emits the drag as synthetic wheel notches so xterm's OWN listeners decide the meaning.
- Predictive text bypasses xterm's input path on PHONE ONLY: xterm 6.0.0 mishandles autocorrect events (upstream `xtermjs/xterm.js#3600`, open). Desktop is untouched, where the same takeover would regress CJK composition.

## CSS Convention

- Tailwind utility classes for static markup in `index.html`; semantic classes in the `components` layer stylesheets for JS-created DOM.
- State-driven styles via `[data-state]` selectors; layout branches via `[data-layout]`.
- Animations and pseudo-elements live in the `components` layer stylesheets; theme tokens in `public/tailwind.css` via `@theme`, applied by `public/theme.ts`.
