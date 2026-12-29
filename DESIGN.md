Values (colors, type, radius, shadows, motion) live in `brand-bible/`; this file keeps the rationale behind components, rules and states.

# Design System: Glimmervoid

## 1. Overview

**Creative North Star: "The Phyrexian Console"**

Glimmervoid is a machine intelligence watching its constructs through the night. The surface is graphite tinted violet; a single vivid violet accent is the only chromatic voice in the chrome. State surfaces as cold, exact marks, a tinted card here, a single flash there, only when something actually changes. The console is precise, unsentimental, and a little uncanny: it never blinks and never raises its voice. The operator should feel in command of a board of live agents, not entertained by it.

Everything is monospace. Type is the voice of the interface, and the voice is even, technical, and quiet. Density is welcome where it pays for itself: the operator is watching several terminals at 2am and the layout must reward sustained attention, not a glance. Chrome recedes so the terminal output (the real product) holds the eye. Ornament is treated as suspicious. If a pixel does not carry data or guide the eye to data, it is cut.

This system explicitly rejects the generic AI-SaaS dashboard (no gradient hero, no rounded glass cards, no purple-to-blue gradient, no Inter), the IDE clone (Glimmervoid is a monitor, not an editor), the toy aesthetic (no cartoonish rounding, no primary-color palettes), and the safe corporate committee look (no IBM-blue enterprise design). It is a control room, not a marketing page.

**Key Characteristics:**
- Mono-forward: one typeface family carries headings, labels, data, and body.
- Violet-tinted graphite surfaces and one vivid violet accent used sparingly.
- Flat by default; depth comes from tonal layering and 1px borders, never resting shadows.
- Color and motion are reserved for genuine state signals, so a signal always means something.
- Four interface sizes (the `--type-*` tokens) carry the chrome, each a step smaller on the phone layout, and the doc editor's paper adds its own doc sizes; hierarchy is built from weight, tracking, color, and case, not size.
- Glimmer is the default theme, Glimmer Light its light counterpart, with Phyrexian, Midnight, Golgari and Compleated among the alternates; the system is theme-agnostic and reads colors from CSS variables.

### What needs my attention?

The operator needs to identify a session, see what needs a reply and get back to work without losing their place. Judge the screen with a busy rail and a narrow window. A stable layout can still hide the only part of a name that distinguishes two repos.

- Protect identity first. Move shared context to the heading and wrap names before spending the last column on metadata.
- Give the open session a fill, keyboard focus an outline and urgency a mark with a label. Opening a session should leave the reason it needs attention legible.
- Rank signals by consequence. A failure or a request for input deserves more emphasis than routine completion. Keep unseen outcomes in the jump queue until acknowledged.
- Budget navigation against the space the task needs. Check the remaining pane with a fine pointer as well as a touch screen.
- Reveal secondary controls in a predictable slot. Trading a timestamp for an action is fine if the name and blocker stay readable by keyboard and touch.
- Use motion to explain change. A burst of output earns a pulse. Quiet sessions should settle so a new event stands out.
- Keep recovery close. If a row disappears, its undo action needs a surviving home in the list.

Exercise these states with the browser harness cases in `harness/browser/first-run.ts`, `harness/browser/attention.ts` and `harness/browser/rail-minimize.ts`. Compare matched screenshots for clipped names and obscured controls alongside the shift checks.

## 2. Colors

A violet-tinted graphite dark palette, one vivid violet accent, and a strict, color-blind-safe vocabulary of semantic state colors. Glimmer (the default theme) is documented here; Glimmer Light swaps the same token names to a light scheme, and Phyrexian, Midnight, Golgari, and Compleated swap them to oil-black violet with an orchid accent, blue-purple, green-black, and a light scheme respectively, among other alternate themes.

### Primary
- **Glimmer Violet** (`--accent`): The one accent. Primary actions, current selection, focus rings, the pushed-in view key, the wordmark glyph, connection highlights. It appears on a small fraction of any screen on purpose.
- **Dusk Plum** (`--accent-dim`): The accent's darker partner, for accent borders, CTA strokes, and pulse low-points where the full accent would shout.
- **Accent tints** (`--accent-faint-bg`, `--accent-bg`, `--accent-line`): a hovered thing or a quiet panel, a picked or pressed thing, and the border around it. One strength each, so the same state looks the same on every screen; `tests/gates/ui-size-scale.test.ts` fails on another mix.

### Neutral
- **Graphite** (`--bg`): The base canvas behind everything.
- **Card Graphite** (`--bg-card`): Card and panel fills, the desktop terminal pane background (on the phone a terminal fills the screen, so it takes the canvas color), one step up from the canvas.
- **Header Graphite** (`--bg-header`): The session rail and the gap a pressed view key leaves.
- **Inset Graphite** (`--bg-surface`): Inset surfaces, inputs, the next tonal step up.
- **Rule** (`--border`) / **Dim Rule** (`--border-dim`) / **Lifted Rule** (`--border-hover`): The three-step border ramp. Dim for quiet internal dividers, base for component edges, lifted for hover and elevated surfaces (menus, dialogs).
- **Paper** (`--text-head`): Headings and emphasized text.
- **Pewter** (`--text`): Default body text.
- **Ash** (`--text-dim`): Secondary text, descriptions (meets WCAG AA on bg, card, and surface).
- **Faint Ash** (`--text-muted`): Tertiary labels, captions, the quietest legible text (AA on bg, card, and surface).

### State (semantic, color-blind-safe)
Always paired with a status icon; never carried by hue alone.
- **Working** (`--state-running`): Working.
- **Needs Input** (`--state-waiting`): Needs Input / needs attention / setup-required.
- **Failed** (`--state-failed`): Failed, disconnected, destructive.
- **Exited** (`--state-done`): Exited, the agent process ended.
- **Idle** (`--state-idle`): Idle.
- **Starting** (`--state-starting`): Starting, including worktree preparation.
- **Monitoring** (`--state-monitoring`): Monitoring, a turn ended while background tasks still run.
- **Complete** (`--state-complete`): Complete, a finished turn not yet looked at; also success: merged branches, passing checks.
- **Starting (initializing)** (`--state-initializing`): No status uses it since worktree setup displays as Starting.

Agent marks take their brand color (Claude clay, Gemini blue) only on the selected or hovered session row, because Claude clay reads as failed red to a red-green color-blind eye and Claude sits on most rows.

### Named Rules
**The One Voice Rule.** Glimmer Violet is the only accent, used on roughly 10% of any screen or less. Its rarity is the point. Never introduce a second decorative hue.

**The Earned Signal Rule.** A state color that means nothing teaches the operator to ignore it. State color appears only on a real state change, never as decoration. A red on screen is a real failure. The one exception is the doc editor's Markup pen, which writes editing marks in `--state-failed` ink on `--bg-card` paper inside `.doc-markup` only, because a red pen is how a reader knows a mark is an edit; the state-failed on bg-card contrast pair keeps that ink legible in every theme.

**The Tinted Neutral Rule.** No pure black, no pure white. Every neutral is tinted toward the brand violet. Backgrounds run graphite with a trace of violet; the lightest text is a violet-tinted paper white, not #fff.

## 3. Typography

**Display Font:** none. The system is mono-forward.
**Body / UI Font:** CommitMono, bundled as woff2 in `public/fonts/` under the SIL OFL 1.1 (licence in `assets/fonts/`) so every machine renders the same face (Cascadia Code, Fira Code, Consolas, Menlo, monospace remain as fallbacks).

**Character:** One programmer's-typeface voice for everything. It reads as an instrument readout, not a document. Because the family is fixed and the size range is narrow, hierarchy is carried by weight, letter-spacing, color, and uppercase, not by large type.

### Hierarchy
Each role names a `--type-*` size token in `public/style.css`, and Tailwind exposes the same four as `text-meta`, `text-body`, `text-title`, `text-display`; `tests/gates/design-type-scale.test.ts` fails any other size and keeps these sizes equal to the tokens.

- **Display** (700, `--type-display`, 0.1em tracking, uppercase): The GLIMMERVOID wordmark, the loading screen, and the big stat numbers. The only place tracking opens up this wide.
- **Title** (700, `--type-title`): Page titles, plan headings and first run. A section inside a page takes a Section Heading. Dialog titles stay at body size.
- **Body** (400, `--type-body`, line-height 1.5): Base reading size; the document default.
- **Meta** (400, `--type-meta`, line-height ~1.55): Descriptions, summaries, secondary metadata. The workhorse of the dense panels, and the floor: CommitMono's 0.54 x-height keeps 12px legible, and 11px on a phone, whose denser screen is held closer.
- **Label** (700, `--type-meta`, 0.08em tracking, uppercase): Section eyebrows and state badges. A form field's label is sentence case, like the title of a settings row. A style of the meta size, not a brand bible scale role; the tracking gate pins it.
- **Field** (400, `--type-field`): Phone and touch dialog inputs, selects and textareas. Fixed at 16px on both layouts, because iOS Safari zooms the page into any smaller focused field.
- **Phone sizes:** the four chrome roles are smaller under `[data-layout="phone"]` in `public/style.css`, since desktop sizes crowd a phone screen; the same gate keeps them above the brand bible floor. Whiteboard content and the doc paper keep the desktop sizes on every layout: box layout is measured for them, and a document reads the same on every device.
- **Doc** (IBM Plex Sans; `--type-doc-body` 400 at line-height 1.75, 1.5 on phone; `--type-doc-h1` and `--type-doc-h2` 700, a third heading at the Title size): The doc editor's paper only.

### Named Rules
Display prompts, consequences, field labels and explanatory text are reading material even inside a compact card. Keep them at Body so moving the same instruction between components never shrinks it. Reserve Meta for secondary data like costs and counts. See `tests/gates/design-type-scale.test.ts` and the `display-pane` browser case for type roles and label fit.

**The Weight-Not-Size Rule.** The type scale is deliberately compressed (four sizes, `--type-meta` to `--type-display`). Build hierarchy with weight, tracking, color, and case. Do not reach for larger sizes to signal importance.

**The Smart Kerning Rule.** Only uppercase text is tracked. CommitMono evens out letter gaps through its `calt` contextual alternates, so lowercase text keeps normal spacing and no rule sets `font-feature-settings`, `font-variant-ligatures`, or `font-kerning`.

**The Monospace Voice Rule.** UI text is monospace. Do not introduce a sans or serif for body, labels, or data. The mono is the brand's voice.

**The Measure Rule.** Cap prose at roughly 78 to 80ch (descriptions already do). Terminal and tabular content may run denser.

## 4. Elevation

Flat by default. Surfaces sit on the canvas and are separated by tonal layering (canvas to card to inset surface) plus 1px borders, not by resting shadows. Cards and panels carry no shadow at rest; hover shifts the border color, not the elevation.

Shadows exist for one job: lifting true overlays (dialogs, menus) off the plane. Their color is brand-tinted, never neutral grey: the shadow base is a violet-tinted near-black. State never glows; it reads through the surface itself, because a blurred halo spends emphasis on empty space around the thing that changed.

### Shadow Vocabulary
- **shadow-sm** (`0 2px 8px` violet-tinted): subtle lift, small popovers.
- **shadow-md** (`0 4px 12px` violet-tinted): raised controls.
- **shadow-lg** (`0 8px 24px` violet-tinted): menus, status popovers.
- **shadow-xl** (`0 8px 24px` denser violet-tinted): modal dialogs.
- **State emphasis** (no blur): a tonal fill mixed from the state color, a border stepped up in tint or weight (a solid inset ring adds weight without shifting layout), and one motion on entry that settles and stops. WAITING takes all three; FAILED and COMPLETE take only the border tint.

### Named Rules
**The Flat-By-Default Rule.** Surfaces are flat at rest. A shadow appears only to lift a true overlay off the plane. If a card has a resting drop shadow, it is wrong.

**The No-Glow Rule.** Nothing blurs an accent or state color into a glow: no blurred box-shadow, drop-shadow, text-shadow or radial haze, on the dashboard or the site. `tests/gates/no-glow.test.ts` fails on one that reads an accent or state token directly or through a custom property.

**The Tinted Shadow Rule.** Shadows are violet-tinted near-black (mix the accent into the shadow), never raw rgba black. Pure-black shadows read as a 2014 app.

## 5. Components

A primitive's look sits in the `primitive-look` cascade layer above every component stylesheet, and only its layout sits in `primitive-layout` below them (`public/tailwind.css`), so a container can place a primitive but never restyle it; `tests/gates/ui-primitives.test.ts` fails on a declaration in the wrong layer, an unlayered stylesheet, or `!important` outside `public/ui/`.

Every interactive element ships default, hover, focus-visible, active, and disabled states. Focus is always a visible 2px lavender outline with an offset; it is never removed without replacement. Disabled is 40% opacity.

### Spacing and corners
Padding, margins and gaps use the spacing scale in `brand-bible/shape.yaml`, and corners use `--radius` or `--radius-lg`, so parts made months apart still line up. `tests/gates/ui-size-scale.test.ts` reads every dashboard stylesheet outside the frozen features and fails on a value off the scale, a disabled opacity or focus ring of its own, or a raw blurred shadow.

### Control sizes
One size scale for every control, set in `public/style.css` with larger phone values: `--control-height`, `--control-height-small`, `--control-padding-inline`, `--control-padding-inline-small`, `--chip-height` and `--chip-padding-inline`.
- **The rule:** every control primitive in `public/ui/` draws its height and inline padding from these tokens, so a button, a field and a switch row in one line stand the same height. The one exception: a text field stays 44px tall with `--type-field` on phone at either size, because iOS zooms into any smaller focused field.

### Buttons
Every action button is the Solid `Button` from `public/ui/Button.tsx`, and a link drawn as a button is `LinkButton` beside it (look in `public/ui/button.css`); code that builds plain elements calls `button()` from `public/ui/button.ts`, which draws the same thing; `tests/gates/ui-primitives.test.ts` fails on a hand-rolled one.
- **Look:** flat, nearly square (`--radius`), uppercase tracked mono like the card face tabs, so an action reads as an instrument control, not a web link.
- **Variants:** primary (lavender outline, the one forward action in a group), secondary (base border, Cancel, Edit, Copy), danger (red-tinted outline, an action that loses work, always behind a confirm), quiet (no border, a low-stakes extra), icon (square, glyph only, label carried as the accessible name and hover tip).
- **Sizes:** default for dialogs and panels, small for dense rows and card chrome. The phone layout draws default buttons 44px tall and small ones 32px; an invisible extension brings any smaller button's hit area to 32px tall, and to 44px on every side on a coarse pointer, since a mouse extension that also reached sideways would steal clicks from a neighbor 2px away (`tests/gates/ui-primitives.test.ts` fails without it).
- **No state in the button:** the label never changes and nothing renders inside it while work runs; disable it and put progress or a new-output dot beside it.
- **Pressed and shortcut:** a button that toggles or marks the picked choice carries `aria-pressed`, drawn with a lavender fill; a keyboard shortcut shows as a key cap after the label, and a button showing one draws no outline of its own, because an outlined key cap inside an outlined button reads as a button nested in a button. The phone, which has no keyboard, hides the key cap and keeps the button's outline.
- **Layout belongs to the parent:** the `class` on `Button` is for placement only, never its look; spacing and alignment come from the container.

### Page Header
Usage, Packs, Trace and every Settings page open with the Solid `PageHeader` from `public/ui/PageHeader.tsx`, so an operator finds the title, its status and its controls in one place on desktop and phone.
- **Look:** a Title at the start of the row, muted status text beside it that shrinks first, controls at the far end, then a `--type-meta` description and a 1px rule.
- **Page size:** `--page-padding` and `--page-max-width` set the space around a page; Settings alone keeps a narrower reading column.

### Section Heading
A section eyebrow above a list or grid is the Solid `SectionHeading` from `public/ui/SectionHeading.tsx` (look in `public/ui/section-heading.css`).
- **Look:** the title is a Label (the `.ui-label` utility, which also serves any plain eyebrow), `--text-muted` by default; a count follows in `--text-dim` tabular figures, then an optional `--text-muted` hint, which takes its own line on the phone, then optional actions pushed to the right edge; every part sits 8px from the next.
- **Options:** `title`, `level` (2, 3, 4, or `'none'` for a div), `count` (a number or text such as `1 / 5`, hidden when null), `tone` (`muted`, `strong` for Paper, `waiting` for the Needs Input amber), `hint`, `actions`.
- **Layout belongs to the parent:** rules, borders and outer spacing come from the container or a placement class the caller adds.

### Tags
A static label (a scope, an effect, EXPERIMENTAL, a pack state) is the Solid `Tag` from `public/ui/Tag.tsx` (look in `public/ui/tag.css`). It is not a button and not a status: a session or pull request status is a State Badge from `public/Signal.tsx`.
- **Look:** uppercase tracked mono `--type-meta`, 700, `--chip-height` tall with `--chip-padding-inline` each side (the key cap's size), a full 1px border at the 2px pill radius, no fill, so it reads lighter than a button beside it. An empty tag hides itself.
- **Options:** `text`, `tone` (muted by default; neutral in `--text-dim`; accent in lavender; warning in Needs Input amber; failed in Failed red, each with a 55% border), and `shape` (box by default, pill for the Packs cards). It takes no `title`: a hover tip is banned (`tests/gates/no-tooltips.test.ts`), so the text says it all.
- **Layout belongs to the parent:** `Tag` takes no class; spacing and placement come from the container.

### Disclosures
Every collapsible section is the Solid `Disclosure` from `public/ui/Disclosure.tsx` (look in `public/ui/disclosure.css`), a native `details`/`summary` pair, so keyboard and screen reader behavior come from the platform.
- **Options:** `summary` (text, nodes, or JSX), `body` (JSX, nodes, or a function the first open renders, for heavy content; or `children`), `open`, `class`, `summaryClass`, `bodyClass`, `dataAttributes`, and `onToggle(open)`.
- **Marker:** one chevron that turns down, muted until hover, everywhere something expands in place, so the same shape always means the same thing. The summary carries the lavender focus ring and is at least `--control-height-small` tall, `--control-height` on the phone for the tap target.
- **Show details:** `DetailsBlock` (`text`, optional `class`) is the one Show details fold over a bordered, scrolling `pre` for a raw error or command output.
- **Layout belongs to the parent:** spacing, borders and full-width rows come from the caller's `class`, `summaryClass`, and `bodyClass` props.

### Checkboxes and Radios
A labelled checkbox is the Solid `Checkbox` and one choice of a radio group is `Radio`, both from `public/ui/Checkbox.tsx` (look in `public/ui/checkbox.css`). A boolean setting stays a `role="switch"`; these are for picking items and choices.
- **Look:** the box (lavender `accent-color`) then its label in `--text-dim` mono `--type-meta`, 8px apart, at least `--control-height` tall (28px, the height of a button beside it); the whole row is the hit target. An optional hint sits under the label in `--text-muted`, tied to the box by `aria-describedby`.
- **Options:** `label` (text or a node), `checked`, `disabled`, `value`, `hint`, `accessibleName` (when the visible label is not the name), plus `onChange(checked)` for a checkbox, and `name`, `value` and `onSelect()` for a radio.
- **States:** a 2px lavender focus ring on the box, Paper text on hover, and the row dimmed while the box is disabled. On phone the row is at least 44px tall (the phone `--control-height`) in `--type-body` with a 20px box.
- **Layout belongs to the parent:** neither takes a class; a list stacks its rows with its own gap.

### Key Caps
A keyboard key is the Solid `Keycap` (`text`, optional `tone` `neutral` or `accent`) from `public/ui/Keycap.tsx` (look in `public/ui/keycap.css`), and a chord of keys is `KeyChord` (`keys`), the caps joined by a muted `+`; a chord marked `data-look="raised"` draws pressed keys tinted by its container's `--keycap-tone`. Platform naming (Cmd or Alt) stays in `public/shortcuts.ts` and `public/ShortcutKeys.tsx`, which draw through them.
- **Look:** bold mono `--type-meta` in Paper on the surface fill, `--chip-height` tall with `--chip-padding-inline` each side (a tag's size), a 1px Rule border at the 2px pill radius, so a key reads as a key and not as a chip or a button. The caps of a chord sit 6px apart.
- **Layout belongs to the parent:** neither takes a class; a surface that hides its caps on the phone, which has no keyboard, hides its own container. A button's own shortcut cap (`Button` `shortcutKey`) keeps its own look, and is that button's one outlined shape (see Buttons).

### Meter
A horizontal track and fill showing one value from 0 to 1 is the Solid `Meter` from `public/ui/Meter.tsx` (look in `public/ui/meter.css`).
- **Look:** a `--border-dim` track with 2px corners and a flat fill, no glow, no animation.
- **Options:** `value` (clamped to 0..1), `label` (the accessible name; given, the bar is a `role="meter"` with `aria-valuenow` in percent and an optional `valueText`; omitted, it is `aria-hidden` and the text beside it must carry the number), `tone` (accent by default; muted for a neutral share; waiting and failed only for a real limit state, per the Earned Signal Rule), `thickness` (hair 2px, thin 4px, default 6px, thick 8px).
- **Layout belongs to the parent:** the container sizes and places it, as `.usage-share > .ui-meter` sets its width.
- **One value only:** a bar with several segments, a projection or a marker (the Usage pace bar) is its own component.

### Segmented Control
A group of options with exactly one picked is the Solid `Segmented` from `public/ui/Segmented.tsx` (look in `public/ui/segmented.css`): the Settings choice rows, the Usage period, range and measure switches, and the Reviews and Changes layout switches.
- **Look:** one 1px Dim Rule frame at `--radius`, options split by the same rule, uppercase tracked mono `--type-meta` at 700 like a button (`--type-title` on phone, as the button draws); the picked option takes Paper text on the `--accent-bg` wash, never a heavier weight, so picking never shifts layout. The whole control, frame included, stands at the shared control sizes like a button: `--control-height` (28px, 44px on phone) by default, `--control-height-small` (22px, 32px on phone) at `size: 'small'`, with the matching inline padding tokens; `width: 'fill'` keeps the same height.
- **Options:** `label` (or `labelledBy` an existing heading id) names the group; `options` are `{ value, label, icon? }`; `value` is the picked one; `onChange` fires on a pick; `width: 'fill'` stretches the options across the parent, the default `auto` sizes to its labels; `size` is `default` (Settings) or `small` (the dense panel switches: Usage, Reviews, Changes).
- **Keyboard:** a `radiogroup` of `radio` options with one tab stop; the arrow keys move the pick and focus together, wrapping at the ends.
- **Layout belongs to the parent:** it takes no class; a container places and hides it.

### Copy Button
A button that copies text to the clipboard is the Solid `CopyButton` from `public/ui/CopyButton.tsx` (look in `public/ui/copy-button.css`): a `Button` with a `role="status"` line beside it that says Copied or Copy failed, then clears after `clearAfterMs` (1600 by default). The label never changes.
- **Options:** `text` (read at click time), `label` (Copy by default), `accessibleLabel` for a glyph label such as `#`, `action`, `variant` (secondary or quiet), `size` (default or small), `hidden`, and `statusResetKey` (clears status when a surface reuses one control for new text).

### Inputs / Fields
Every single-line field is the Solid `TextInput` and every multi-line one `TextArea` from `public/ui/TextInput.tsx` (look in `public/ui/text-input.css`). Options: `type` (text, search, number, url, password), `size` (default, or small for a search filter in a dense header, drawn at the shared control sizes: 28px or 22px tall on desktop; on phone both sizes stand 44px tall in `--type-field`, the one exception to the scale, because iOS zooms into any smaller focused field), `value`, `placeholder`, `label` (the accessible name) or `labelledBy`, `id`, `spellcheck`, `disabled`, `onInput`, `onChange`, and `rows` for `TextArea`. A field opts out of password managers unless it is a password, fills the width its parent gives it, and takes no layout option: the container sizes and places it.
- **Style:** Inset Graphite fill, 1px Rule, `--radius`, padding 8px 12px, Paper text, mono `--type-body` (`--type-field` on phone).
- **Focus:** border shifts to Glimmer Violet (no glow). Placeholders use Faint Ash.
- **Label:** sits above the field in bold sentence case, like the title of a settings row, so a form in a dialog reads like a form in Settings.
- **Error:** Failed red caption below the field, hidden when empty.
- **Dropdowns:** a native `<select>` is the Solid `Select` from `public/ui/Select.tsx` (look in `public/ui/select.css`): the field style above, filling its slot, with a `--border-hover` border on hover. Options are `options` (value and label), `value`, `missingValue` (a value not offered shows the first option, or nothing with `blank`, as Settings does so an invalid stored value is not hidden), `onChange` (gets the chosen value), `label` or `labelledBy` for the accessible name, `id`, `disabled`, and `size` default or small (`--type-meta`, for dense tool panels), drawn at the shared control sizes like a text field: 28px or 22px tall on desktop, and 44px in `--type-field` at either size on phone. It takes no layout class; the parent sets width and placement.

### Switch
A boolean setting that takes effect at once is the Solid `Switch` from `public/ui/Switch.tsx` (look in `public/ui/switch.css`): a checkbox with `role="switch"`.
- **Options:** `checked`, `onChange(checked)`, an accessible name as `label` or `labelledBy` (one of the two), and `disabled`. A caller that must undo a change (a danger confirm) resets the rendered input's `checked` itself, as `public/settings/SettingsToggleControl.tsx` does: its `checked` value never moved, so passing it again redraws nothing.
- **Look:** a pill track in Rule on Inset Graphite with a `--text-dim` knob; on, the track takes a lavender border and the `--accent-bg` fill and the knob slides right in lavender. Focus is the 2px lavender outline, disabled drops to 40% opacity, and reduced motion stops the slide. The 36px by 20px track sits centered in a `--control-height` box (28px), so a switch row stands level with a button beside it. On phone it grows to a 56px by 44px target (the phone `--control-height`) with a 30px track.
- **Layout belongs to the parent:** it takes no class; alignment and spacing come from the row.
- **Field row:** the Solid `Field` from `public/ui/Field.tsx` (look in `public/ui/field.css`) wraps any control in the label, an optional `hint` and an optional `error`, linked by `for` or `aria-labelledby` and `aria-describedby`; `labelTarget` names the input inside a composite control. Layout `stacked` (default, label above), `grid` (140px label column, one column on phone) or `inline`. It takes no class: spacing between fields belongs to the parent.

### Cards / Containers
- **Corner style:** `--radius-lg` (the large step).
- **Background:** Card Graphite on the Graphite canvas.
- **Border:** 1px Rule at rest, shifting to Lifted Rule on hover. No resting shadow.
- **State:** session cards drive their entire treatment from a `data-state` attribute, layering a state-colored border and, for WAITING, a tinted fill, never a glow (RUNNING, WAITING, COMPLETE, FAILED, etc.). Never nest a card inside a card.
- **Internal padding:** from the spacing scale, 24px on dialogs and 12px or 16px on cards; a page's edges come from `--page-padding`.

### Empty State
Every "nothing here yet" placeholder is the Solid `EmptyState` from `public/ui/EmptyState.tsx` (look in `public/ui/empty-state.css`): mono `--type-meta` in `--text-muted`, held to a 78ch measure, with an optional bold Paper `title` above the text and optional `actions` (buttons, chips) in a wrapping row below it, each 8px apart. It says what is missing and the one way to fill it; it also carries loading text, and is never a failure message.
- **Variants:** inline (the default, one muted line in the flow of a panel), boxed (a 1px dashed Rule box with 16px 12px padding, for a list or canvas that has nothing yet), centered (centered in its region in Ash, with 24px padding and a 44ch measure, for a pane whose whole job is the missing thing).
- **Layout belongs to the parent:** `EmptyState` takes no class, so a caller wraps or places it from the container.

### Navigation
- **View keys:** the primary views are a row of cassette deck keys (`public/cassette-keys/CassetteKeys.tsx`), under the logo on the session rail and along the bottom of the phone. One key is always pushed in and stays down, so the keys name the view on screen, and the page's own header names the page. A key travels down under the pointer and locks a little above the bottom of its travel; the pushed-in key lights like a clear key with a lamp under it: a lavender wash through its cap, a lavender rim and a brighter front lip, all flat fills, never a glow. On the minimized rail each key is a separate rounded square as wide as the rows below it. The row has no box around it and the gap above a pushed-in key is the color of what it sits on, so it reads as part of the surface. A small steady lamp shows when a view has something new; it never pulses, because a lamp that animates for minutes reads as noise.
- **More:** a screen, not a pop-up, that lists every view except the fixed keys, each row ending in a pin that puts the view on a key or takes it off. Focus and More are always keys (Session too on the phone), and four keys is the most. When the free keys are taken, a new pin replaces the one pinned longest ago, so no pin is ever dead; the replaced row is in view and one tap undoes it. A pack's panel waits in More for the operator to pin it and never takes a key by itself. The More key stays pushed in inside a view without a key, and pressing it again returns to the list.
- **Board:** the shared board has one button on desktop, in the tools at the foot of the rail, so it is in the same place on every page. It opens the board beside the focused session and a second press closes it. The phone has no room for two panes, so there the board is a row in More.

### State Badge (signature)
- Uppercase mono, `--type-meta`, 700, 0.08em tracking, colored by `data-state` and always preceded by a status icon: a bare SVG mark, never a symbol cut out of a filled circle, because the shape alone must name the status at 12px. Every surface and the site legend draw it from `shared/state-icons.ts`, so no view keeps its own copy. The live states borrow the brand mark (Working a small solid diamond, Monitoring an eye, Starting spinning brackets, an ended session a closed outline, a session not started yet the unlit brackets); the states you act on or read an outcome from keep plain symbols (question mark, check, X, pause bars), because clarity at 12px beats family resemblance. Starting spins and blurs at top speed, Working pings once per burst of terminal output, and a change of state animates to the next icon in under half a second with its color blended in OKLCH. Icon motion is transform and opacity inside a fixed box, so it never shifts layout.

### Brand Mark
- Four corner brackets around a small diamond light, from `shared/brand-mark.ts`: the wordmark glyph (site nav and dashboard session rail), the favicon (whose light turns amber or red when a session needs you or failed) and the loading screen. While connecting the brackets scan; when the dashboard is ready the mark spins once like a vault dial, the brackets clamp, the light comes on and the mark bursts away.

### Terminal Pane (signature, the core view)
- An xterm.js surface filling each card on the Card Graphite background. The server is a dumb pipe; xterm renders all ANSI. The terminal theme is derived from the active CSS-variable palette at runtime, so it stays in lockstep with the chrome. Chrome around it must never compete with it for contrast or color.

### Permissions Badge
A small uppercase warning chip on any session spawned with skip-permissions. `--type-meta`, 700, 0.08em uppercase in the perms-warn amber-orange (`--perms-warn`), with a full 1px border at 55% and a 14% tinted fill at 2px radius, the same box weight as every other header tag so it never reads larger than its neighbors. Quiet but unmistakable. The chip reads SANE YOLO when the guard is active, retaining amber to signal skipped permission prompts. Note the full border: it deliberately replaced an earlier colored `border-left`, per the side-stripe ban.

### Popup Menu
A trigger button that opens a small menu panel: the card's Session actions, the Settings account menu, and the board's Board actions. The Solid `ActionMenu` from `public/ui/ActionMenu.tsx` owns the wiring: `aria-haspopup`, `aria-expanded`, and `aria-controls` on the trigger, a `popover="auto"` menu positioned relative to the trigger, choosing an item or clicking outside closes it, Escape closes it and returns focus to the trigger, and the arrow, Home, End, and typeahead keys move through the shown items. The panel is a Surface card with a 1px Rule border, `--radius-lg` and shadow-xl; items are `--type-meta` 400 mono at the shared control sizes, at least `--control-height` tall (28px, 44px on phone) with `0 var(--control-padding-inline)` padding, inside 6px of panel padding, with the same 6% text wash on hover (look in `public/ui/popup-menu.css`).

### Whiteboard
The operator annotates and agents author: the operator's board actions are pan, zoom, select, move, delete a selection, mark up, answer an ask and open a card, while agents create and restyle elements through whiteboard ops. Keeping one author avoids two competing authoring paths and keeps the board model simple, so the operator reviews and steers rather than laying out diagrams by hand (`tests/gates/board-authoring.test.ts` fails if an operator authoring path returns).

### Settings View
A primary view with a sidebar of pages, theme first, and one scrolling page. The sidebar stays short enough to show whole on a laptop, so a topic of a few rows is a headed group on the page it belongs to, never a sidebar entry of its own, and no page repeats a control another page owns.
- **Navigation:** search replaces the content column with one flat result list; each hit carries a section breadcrumb and its matched text highlighted, rows and groups accept stable deep links, and `#settings?q=` links to a search. The selected section takes lavender text, a faint lavender wash and a full 1px border. An experimental section or setting carries an amber EXPERIMENTAL tag in the nav and beside its title, in the warning amber, and an experimental page opens with one caution line. Tab order is one bordered list of rows, each with a grip, the tab name and quiet up and down arrow icons; a row drags onto another to take its place. A failed update shows one `ErrorLine`, with the steps, raw reason and build output folded behind Show details. On phone, Settings opens as a section list under the search box, a section opens as a nested screen with a Back control, and search results use the same flat list.
- **Content:** all settings in the selected section stack under anchored headings, text on the left and every control in one fixed 280px column on the right. The page title carries the scope most of its rows share, and a group heading carries its own when it differs; a row carries a scope chip only when it differs, and an effect chip only when the change waits for new sessions or a restart. Reset appears only off the default, and the copy-link `#` only on hover or focus. A change saves at once and the row shows saved or the server's error beside the control. The flying-animal controls sit behind one Advanced disclosure.
- **Controls:** boolean settings are lavender switches (`role="switch"`) right-aligned in the control column; other checkboxes use a lavender accent-color; a config.json-only result shows a mono key plus a quiet config caption. Danger settings use an amber full-border warning and a confirm dialog before the save. Field errors use Failed red. On phone, fields fill the width with 44px targets and 16px inputs.

## 6. Do's and Don'ts

### Do:
- **Do** keep Glimmer Violet (`--accent`) to ~10% of any screen. One voice, used rarely (the One Voice Rule).
- **Do** carry state with an icon plus shape plus color, never hue alone. State must read for a color-blind operator.
- **Do** speak in monospace (CommitMono) for all UI text, and build hierarchy from weight, tracking, color, and case rather than size.
- **Do** keep surfaces flat at rest; convey depth with the canvas/card/surface tonal ramp and 1px borders.
- **Do** reserve tinted surfaces and motion for genuine state changes (running, waiting, failed, connecting).
- **Do** tint every neutral toward violet; use Paper (`--text-head`), never #fff, and Graphite (`--bg`), never #000.
- **Do** give every interactive element a visible 2px lavender focus ring with offset; the tool is keyboard-first.
- **Do** let the terminal output be the loudest thing on screen. Chrome recedes.

### Don't:
- **Don't** build the generic AI-SaaS dashboard: no gradient hero, no rounded glass cards, no purple-to-blue gradient, no Inter.
- **Don't** make it look like a VS Code or IDE clone. Glimmervoid is a monitor, not an editor.
- **Don't** use a children's or toy aesthetic: no cartoonish rounded-everything, no primary-color palette.
- **Don't** fall back to safe corporate enterprise design (IBM-blue committee look).
- **Don't** use gradient text (`background-clip: text` over a gradient). Emphasis comes from weight and color.
- **Don't** use glassmorphism or decorative blur. Chrome surfaces are opaque; backdrop-filter was deliberately removed from them. The one sanctioned exception is the full-screen loading / shutdown overlay (a true overlay moment, not chrome), which may blur its scrim.
- **Don't** apply a side-stripe accent (`border-left`/`border-right` > 1px as a colored stripe). Use full borders, background tints, or a leading glyph. `tests/gates/no-glow.test.ts` fails on one.
- **Don't** give resting surfaces a drop shadow, and never a raw rgba(0,0,0) shadow. Shadows are violet-tinted and state- or overlay-driven only.
- **Don't** add a second decorative accent hue, or spend a state color on anything that is not that state (the Markup pen's red ink is the one exception, per the Earned Signal Rule).

## 7. States

Process (motion, inline feedback, failure and empty states) comes from the `designing-ui` skill; this section names the one pattern each situation uses here.

| Situation | Pattern |
|---|---|
| Empty panel, or one still loading | `EmptyState` (`public/ui/EmptyState.tsx`): `inline` in a list or section, `boxed` where the thing will appear, `centered` when it is all a pane shows. Loading copy is "Loading" and the thing, with a period; "Checking" is for asking a service outside this host |
| Error with a cause on screen | `ErrorLine` (`public/ui/ActionStatusLine.tsx`), beside the field or button that caused it |
| Error with no local home | an inline line in the panel or card that owns the failed work |
| Warning, or an error a whole region is stuck on | `Message` (`public/ui/Message.tsx`), `warning` or `error`: one tinted box, body text in the normal text color |
| Destructive confirm | `openConfirmDialog` (`public/session-card/modal.ts`), or the prompt a rail row turns into; the safe answer comes first and takes focus, and neither answer lies under the control that asked |
| Success | the changed thing shows its new state in place, as settings rows show "saved" |

No toasts: transient corner notices are not used anywhere; an outcome with no local home goes to the status line (`reportUnsourcedError` in `public/action-status.ts`). Information nobody asked for (an error with no local home, an update, the GitHub star request, a Your day tip) is a row in the one notice stack (`public/ui/Notice.tsx`), which lies over the top of the page on desktop and phone and moves nothing.
