# DESIGN.md — Deck UI style guide

Source of truth for the desktop app's look & feel (`desktop/`). The patterns
below were extracted from the stylesheet validated by user feedback on `main`
(`desktop/src/renderer/src/styles.css`). Read this BEFORE creating or modifying
any UI (new view, dialog, button, badge, banner…) and reuse these recipes
instead of inventing new ones. One stylesheet for the whole renderer:
`desktop/src/renderer/src/styles.css` — no CSS-in-JS, no inline styles (except
truly dynamic values like a per-session colour).

## 1. Design tokens

Everything themable goes through CSS variables declared on
`[data-theme='dark']` / `[data-theme='light']`. **Never hardcode a grey** —
use the variables so both themes keep working.

| Variable       | Dark      | Light     | Role                                   |
| -------------- | --------- | --------- | -------------------------------------- |
| `--bg`         | `#181818` | `#f3f3f3` | Window background                      |
| `--bg-2`       | `#202020` | `#ffffff` | Panels, sidebar, tiles, modals         |
| `--bg-3`       | `#2a2a2a` | `#e8e8e8` | Inset surfaces, neutral buttons        |
| `--fg`         | `#e4e4e4` | `#1f1f1f` | Primary text                           |
| `--fg-dim`     | `#9a9a9a` | `#6a6a6a` | Secondary text, ghost buttons, meta    |
| `--border`     | `#333`    | `#d4d4d4` | 1px separators and control borders     |
| `--accent`     | `#4488ff` | `#2563eb` | Blue — primary actions, active/selected|
| `--accent-fg`  | `#fff`    | `#fff`    | Text on accent                         |
| `--danger`     | `#e05555` | `#c23b3b` | Red — destructive                      |
| `--selected`   | `#2d3b52` | `#d8e6ff` | Selected row background                |
| `--glow`       | `#d4a24a` | `#b8860b` | Gold — attention-glow halo (see §5)    |
| `--action-prompt` | `#e0b341` | `#b07d10` | Yellow — "compose / insert a prompt" |
| `--action-expand` | `#a06bff` | `#7c3aed` | Violet — "maximize / restore a tile" |
| `--locked`     | `#e0b341` | `#9a6700` | Amber: "held, agents may not act on it"  |
| `--recommend`  | `#ffb26b` | `#b45309` | Light orange: "recommended by the agent" |
| `--count-subagent` | `#e08a3c` | `#a84f17` | Orange: active subagents of a session row |
| `--count-shell` | `#3ec46d` | `#1f7a45` | Green: background shells of a session row |
| `--select-arrow` | data URI | data URI | Chevron drawn for `<select>` (see §4)  |

Layout tokens: `--gap: 8px`, `--radius: 8px` (containers), base font 13px
(`ui-sans-serif` stack). Controls (buttons, inputs) use radius **6px**; small
inline elements 4px; pills `999px` (badges) or 10–12px (chips, peer tag).

**`--mono`** is THE monospace face — ids, code panes, diffs, logs, terminal
metadata. It is theme-independent, so it lives on `:root` and not in the two
colour blocks. Write `font-family: var(--mono)`; never paste a stack. Four
inconsistent stacks used to coexist in one window while 16 selectors asked for
a token nobody had declared, so two different monospace faces rendered side by
side. A dead token is invisible: `var(--x)` with **no fallback** on an
undeclared `--x` is invalid at computed-value time, the property becomes
`unset`, and `background: var(--bg-1)` simply paints nothing (that shipped for
20 days across git, Explorer and diff surfaces). `tests/desktop-css-tokens.test.ts`
is the guard: every token consumed under `desktop/src` must be declared in a
stylesheet or listed there as runtime-injected from TypeScript.

## 2. Colour semantics

Colour is meaning. Do not repurpose these:

- **Blue `var(--accent)`** — accept / validate / primary action ("Add peer",
  "Create", "Save", restore-workspace primary), active nav item, selected
  tile/row, focus border, thinking pulse.
- **Orange `#e08a3c`** — restoration actions ("Restore previous",
  template "Apply"). Filled, white text. (Worktree "orphan" warning uses the
  close `#e08a2e`.)
- **Light orange `var(--recommend)`** -- recommended by the agent: the answer
  chip an agent marked with `recommended` on `ask_operator`, in the Deck inbox
  and the Avatar Réclame card (`.inbox-option.is-recommended`). Border and
  filled-star glyph only, the label keeps `--fg`; the star says it without the
  colour. Never the restore orange `#e08a3c`, never `--glow`. 3:1 or more on
  the chip background `--bg-3` (8.09 dark, 4.10 light) and on its 12% tint
  (6.24, 3.53). The light value stays at hue 26: a redder orange read as the
  Decline red next to it.
- **Red `var(--danger)`** — destructive: filled for the confirming action of a
  deletion (`.primary.danger`, `.ws-btn-danger`, `.template-del`), red
  text/border outline for row-level destructive actions (`.wt-actions
  .danger`, `.rm-detail-actions .danger`, `…-danger:hover` on ghosts). The
  template trio's "Cancel" red is `#e0655b`.
- **Purple `#a06bff`** — "Use template" (distinct from restore orange);
  violet `#b678ff` = "needs you" attention pulse.
- **Green** — positive states: `#3ec46d` running dot, `#2f7d4f` success toast.
- **Amber** — transient/warning states: `#e0b341` starting dot & "local"
  badge, `#9a6700` info toast.
- **Amber `var(--locked)`**: held, an operator-locked session (sidebar row
  frame `.row-locked` + padlock `.row-lock`) and a roadmap card claimed by an
  agent (`.rm-badge-locked`, `.rm-badge-lock-remote`, `.rm-locked-note`,
  `.wf-node.is-locked`). A lock rule never hardcodes the amber
  (`tests/desktop-css-tokens.test.ts`); `.rm-card-contested` keeps the raw
  `#e0b341` on purpose, it is the warning tone. The item modal's priority
  pill (`.rm-badge.rm-prio-*`) stays `--fg-dim`: a "should" amber beside
  the lock badge would read as a second lock. Not
  `--action-prompt`: that one already colours the context ring inside the
  same row. The light value is the info-toast amber `#9a6700`: a 1px
  outline needs 3:1 on both sides, and it measures 4.87 on white, 3.87 on
  `--selected`, 3.97 on the hover `--bg-3`.
- **Context ring states** (`ContextRing.tsx`, 13px, Claude tiles only): a
  measured reading is a solid arc in `--fg-dim` / `--action-prompt` /
  `--danger` (70/90 bands); a source with no reading yet is the dashed full
  ring (`.context-ring-unknown`); no report at all is the track crossed by a
  diagonal bar at opacity 0.55 (`.context-ring-unavailable`), never an empty
  track, which would read as 0%. A non-Claude tile shows no ring.
- **Background work counts** (`.row-counts`, sidebar session row): orange
  `var(--count-subagent)` counts active subagents (theatre-mask glyph), green
  `var(--count-shell)` counts background shells (lychnos glyph). A zero count
  shows no badge; a session with no count source shows none either. Not
  `--accent`: blue is already the identity of the row (laurel, branch). Two
  looks share these tokens, picked in Settings (`countBadgeStyle`): tinted
  glyph and number (default), or a filled pill whose text is `--bg-2`. Contrast
  on `--selected`, the darkest surface of the row: 4.23 / 5.01 dark, 4.40 /
  4.25 light. Unfolded, the two badges stack in one column; a row under 300px
  then drops the model pill and the padlock together, in one rule (the ring
  keeps the model, the frame keeps the lock). Folded, they
  take a second line of their row, numbers only.
- **Banner red `#a03030`** — full-width outage banner (state, not event).
- **Gold `var(--glow)`** — the "enchanted glyph" attention halo (§5). User-
  configurable (AppConfig.glowColor); never reuse it for anything but
  attention effects.

**Review marks.** The zones of an annotate review wear categorical identity
colours, the first 8 entries of the session palette (`REVIEW_MARK_COLORS`),
shared by the mark over the page and the panel card. They carry no meaning and
are never reused as a semantic colour.

**Lot colours** (`--lot-0` .. `--lot-7`, one value per theme). The app gives
each open named lot a slot; the colour is identity, never state. It shows as a
3px stripe on the left of a board card (`.rm-card-lot`), on the lot picker
(`.wf-lot-trigger.has-lot`) and as an 8px dot in the picker menu
(`.wf-lot-dot`). The lot NAME is a `--fg-dim` pill (`.rm-badge-lot`): the
colour stays on the stripe, so no hue has to carry text. The stripe is an
inset `box-shadow`, not a border, for two reasons: hover and selection repaint
`border-color` and would erase it, while the conflict and contested rings set
their own `box-shadow` later in the stylesheet and replace it, so a state ring
always wins on a card that carries both. A closed lot loses its colour and
keeps its pill; the default queue has neither, and the picker draws it as an
empty ring, never a grey disc that would read as a ninth lot. The palette
excludes red and amber-orange (conflict, contested, lock), the accent blue and
the directive violet `#a071e8`.

**Tile-head action tones.** The four actions that repeat in every terminal head
(agent AND supervisor) are colour-coded at rest, because four identical grey
glyphs in a row are unreadable at a glance: yellow `var(--action-prompt)`
insert a prompt · blue `var(--accent)` open the browser view · violet
`var(--action-expand)` maximize/restore · red `var(--danger)` close. Hover keeps
the tone and only brightens it (`filter: brightness(1.15)`) — swapping the
colour for `--fg` on hover would erase the coding. Classes: `.tile-btn-prompt`,
`.tile-btn-browser`, `.tile-btn-expand`, `.tile-btn-danger`. Yellow here is
`--action-prompt`, deliberately NOT `--glow` (which stays the attention halo).

**Syntax colours are OUTSIDE this system** (card `526665f7`). Exactly two
surfaces wear `.shiki-code`: the Files viewer (`ExplorerView.tsx`) and the diff
colorizer (`DiffText` in `DiffPanel.tsx`). A THIRD read-only code surface
exists and is deliberately untouched, the fenced code blocks of a roadmap card
description (`RoadmapItemModal.tsx`): they stay plain text. On the two coloured
surfaces, the token colours come from the VS Code `light-plus` / `dark-plus`
palettes, not from the tokens above. That is deliberate: those colours describe
a GRAMMAR (keyword, string, comment), not a product meaning, so they never
carry a Deck semantic and must never be reused as decoration elsewhere. Two
consequences worth knowing before touching them:

- **The theme switch is a pure CSS flip.** Shiki emits the light colour inline
  on each token and the dark one in the `--shiki-dark` custom property; the
  rule `[data-theme='dark'] .shiki-code span` swaps them. Its `!important` is
  load-bearing, not sloppiness: an inline style outranks every selector, so
  nothing else can win. Nothing re-tokenises on a theme change.
- **In a diff, structure and syntax are two independent layers.** The `+`/`-`
  marker and the tinted background keep saying added/removed (they are not
  spans, so the flip rule leaves them alone), while the code after the marker
  carries the syntax colours. A file whose language is unknown keeps the
  structural layer alone and renders as plain text, never an empty view.
- **Colour has a main-thread price, and it is capped.** Tokenising is
  synchronous (~4.2 ms per KB, measured in the renderer), so a big file freezes
  the whole window. Two caps in `@shared/code-lang` bound it, 64 KB per block
  and 256 KB per request; above them the surface stays plain text. Never widen
  a cap to colour one stubborn file.

## 3. Controls: nothing keeps its native look

**Rule zero for controls: an element that still looks like the OS drew it is a
bug**, exactly like an emoji in JSX. This covers EVERY interactive element, not
just buttons — `<button>`, `<select>`, `<input>`, `<textarea>`, radios,
checkboxes, range sliders. The native Windows/Chromium defaults (grey button,
square white dropdown, blue focus ring) ignore `data-theme` entirely, so one
unstyled control makes a whole view read as unfinished. Two ways to satisfy it:
give the element an archetype class, or rely on a rule that already targets it
(the element-level `select`, `textarea`, `input[type='radio']` and
`input[type='checkbox']` rules, `.modal-actions button:not(.primary)`,
`.field input`). If you introduce a control type this guide does not cover yet, style
it at the ELEMENT level in `styles.css` and document it here — a per-instance
class only fixes the instance you were looking at, and the next one ships bare.

The textarea resize grip is part of the control: the element-level
`textarea::-webkit-resizer` rule repaints it as the `--border` diagonal notch of
`.graph-node-resize-handle`. A textarea that must not be resized sets
`resize: none`; never hide or recolour the grip per instance.

### Keyboard focus

The "blue focus ring" half of rule zero is answered ONCE, at element level:

```css
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
```

It names no class on purpose — a control written tomorrow is themed the day it
is written. `:focus-visible` and not `:focus`, so a mouse click paints nothing.
The recipe is the same accent outline as `.graph-node.is-selected`: "this is the
element in play" already looks like that here.

A control may override it, and several text inputs do (they suppress the outline
and swap `border-color` instead). If you write such an override, give it a
visible focus affordance of its own — suppressing the outline and swapping
nothing leaves the control with no keyboard affordance at all. Note the
specificity: a bare `:focus-visible` is `(0,1,0)`, so any `.class:focus` beats
it, but a `.class { outline: none }` in a BASE rule only wins by source order.

Every `<button>` MUST match one of these archetypes — a bare, unstyled
`<button>` (native grey) is a bug. Either give it an archetype class or place
it in a container whose stylesheet rule styles descendant buttons (e.g.
`.modal-actions button:not(.primary)`).

| Archetype | Class(es) | Recipe | Use for |
| --- | --- | --- | --- |
| Primary | `.primary` | filled `--accent`, white text, no border, radius 6, padding 7px 12px, weight 500 | THE validating action of a view/dialog (aim for one per context) |
| Secondary | `.btn` | `--bg-3` fill, 1px `--border`, `--fg`, radius 6, padding 7px 12px | any standard action that is not the primary one (refresh, export, close…) |
| Compact secondary | `.btn.btn-sm` | same, padding 3px 8px, font 12px | dense rows, inline toolbars |
| Restore | `.btn-restore` (or legacy `.restore-prev`, `.btn-apply`) | filled `#e08a3c`, white text | restoration actions |
| Danger (confirm) | `.primary.danger`, `.ws-btn-danger` | filled `--danger`, white text | the confirming button of a destructive dialog |
| Danger (outline) | `.btn.danger` (scoped variants: `.wt-actions .danger`, `.rm-detail-actions .danger`) | secondary base, red text + red-mixed border | destructive action inside a row/list |
| Danger (icon) | `.icon-btn.danger` | `.icon-btn` base, same red text + red-mixed border as `.btn.danger` | a delete/trash GLYPH in a row (graph list…) — red at rest, a hover-only red reads as neutral |
| Ghost | `.tile-btn`, `.row-btn`, `.mode-btn`, `.icon-btn`, `.context-menu-item`, `.settings-tree-item` | transparent (or `--bg-3` for `.icon-btn`), `--fg`, hover reveals | icon buttons, per-row hover actions, menus |
| Chip | `.chip` | `--bg-3`, border, radius 12, padding 3px 10px, font 12 | preset/token pickers |

State rules (apply to every archetype):

- **Hover**: filled buttons → `filter: brightness(1.08)`; neutral/ghost →
  background swap (`--bg` ↔ `--bg-3`) and/or `--fg-dim` → `--fg`. Always guard
  with `:not(:disabled)` when the button can be disabled.
- **Disabled**: `opacity: 0.4` (0.45–0.5 accepted), `cursor: default`, no
  hover filter.
- Buttons never keep the native border/background: set both explicitly.

**The scoped danger variants in the table above are NOT portable, and this is
the one trap that kills a correct archetype class silently.** `.wt-actions
.danger` and `.rm-detail-actions .danger` score `(0,2,0)`; they work only
because those rows are not inside a `.modal-actions` footer. `.modal-actions
button:not(.primary)` scores `(0,2,1)`, two classes plus one element, so it
repaints every non-primary footer button neutral and BEATS the copied recipe.
Measured twice on the Courrier decline button (2026-08-13): the `(0,2,0)`
attempt still computed `rgb(228,228,228)`; `.modal-actions.inbox-modal-actions
button.danger` at `(0,3,1)` computes `rgb(224,85,85)` = `--danger`. The
recipe itself is `color: var(--danger); border-color: color-mix(in srgb,
var(--danger) 50%, transparent);` with **no** danger-specific `:hover`, since
the archetype's base hover carries it.

**How to check:** after adding ANY semantic colour to a button sitting in a
container that has its own `button` rule, read `getComputedStyle(el).color` on a
real render. Reading the stylesheet proves the rule EXISTS, never that it
APPLIES, and a typecheck, a test and a diff review are all blind to it. Same
failure shape as a className matching no selector at all, different cause.

## 4. Recurring primitives

- **Status dots** (`.dot`): 9px circle — green running, amber starting, grey
  exited, accent pulse "thinking", violet pulse "needs you".
- **Badges**: pill (`border-radius: 999px` or 8–10px), 1px border, 10–11px
  font. Colour = border+text tint, not fill (e.g. `.ws-badge-current` accent,
  `.ws-badge-locked` danger, `.wt-badge-orphan` orange). Counter badges on nav
  icons (`.nav-rail-badge`) are filled accent, 9px bold.
- **A counter that DECOMPOSES a rail badge** (`.git-count`, Git view left
  panel): the same filled accent as `.nav-rail-badge`, so the terms visibly
  belong to that total, on a `.rm-badge` pill placed at the trailing end of the
  line's label row (`.git-target-head`, a flex row whose label carries
  `flex: 1; min-width: 0`). At ZERO the pill stays and drops to the neutral
  `.rm-badge` tint instead of disappearing: an ABSENT counter must keep meaning
  "outside the total", so "counted and clean" and "not counted" can never
  render alike. A list mixing counted and uncounted lines therefore needs its
  groups TITLED, not merely separated.
- **Peer option fields** (`PeerOptionFields.tsx`): the agent, role, model,
  extended-context, effort and Context Size controls of a peer, one
  implementation for the create popover and the template card; a card never
  re-draws them. `ModelField compact` folds the picker behind `.mp-current`
  (the `.colour-btn` box naming the current choice, `›` rotating open) and
  unfolds it in `.mp-panel`. Context Size (clodex only) is `.ctx-row`: the
  shared range input, a right-aligned `.ctx-number` text input in k tokens
  (`aria-invalid` turns its border `--danger`, the range goes in
  `.field-error`) and a `.ctx-unit` suffix; the field never claims to widen
  the model's real window, its help line says so.
- **Toasts** (`.toast`): fixed bottom-center, white text, filled green
  (success), amber (info) or red (error). Transient EVENTS only. Lifetime per
  variant in `toast-timing.ts`: 3 s for success and info, 8 s for error,
  because an error reports an action that did NOT happen and must outlast a
  glance away. A click dismisses it: it covers a tall modal's footer.
- **Status banner** (`.status-banner`): fixed top, full-width, filled dark red
  — persistent STATE (e.g. broker offline). Actions inside use
  `.status-banner-action` (translucent white outline). A dismissed banner must
  leave a red indicator on the nav rail until the state clears. It RESERVES
  its band instead of covering the views: `--banner-h` is 0 until
  `.app:has(> .status-banner)` raises it to the banner's single fixed height
  (38px, every state), `.app` pads its top by it, and every full-height view
  or fixed full-window panel subtracts it (`calc(100vh - var(--banner-h))`,
  `inset: var(--banner-h) 0 0 0`). A new view written with a bare `100vh`
  slides its header back under the banner.
- **Modals**: `.modal-backdrop` (45% black) + `.modal` (`--bg-2`, radius 8,
  padding 20). Footer = `.modal-actions` right-aligned; its non-`.primary`
  buttons are auto-styled as Secondary — order: neutral Cancel left, coloured
  action right. Popovers (`.popover`) are the 420px variant. Header =
  `.modal-head` (flex row, gap 8, `h2` 15px `flex: 1`), which pushes trailing
  icon buttons — the close cross — flush against the modal's own 20px padding.
  Per-modal twins exist (`.rm-detail-head`, `.usage-head`); a new dialog should
  take `.modal-head` rather than mint a third. Never align that cross with a
  `margin-left: auto` or an offset: the title's `flex: 1` is the mechanism.
- **Stacked, movable dialog** (`RoadmapConflictDialog`, the only instance): a
  dialog opened FROM another modal does not close it, so the operator can set
  them side by side. Its backdrop takes a dedicated class one step above the
  modals (`z-index: 55`). The ladder above it: status banner, popovers and
  help at 60, context menus at 70. Below the modals: the inbox panel at 45,
  above the Settings page at 40. A modal veils the rail that opens the inbox,
  so when a modal opens, the inbox is beneath it and takes its veil like the
  page; help stays at 60 because its button stays clickable over a veil, to
  ask about the dialog on screen. When a modal is open beneath it, that
  backdrop turns transparent through `:has()` and the dialog takes the toast
  shadow (no double veil); the veil then passes pointer events through, so the
  modal beneath stays usable, and an outside click no longer closes the dialog.
  Opened alone, it keeps the veil and the outside-click close. Its
  `.modal-head` is the drag handle: pointer capture, plus arrow keys (16 px) once focused, clamped so 120 px stay on
  screen (the parked strip also holds the close cross) and the top never goes
  under the banner; a window resize re-applies the clamp. The close cross and
  Escape still work. Escape listens in the CAPTURE phase and stops propagation,
  only while open and never for a text field outside the dialog, so one press
  closes one layer.
- **Empty states**: centered `.empty-card` (`--bg-2`, border, radius 8) with
  `h2` + dim paragraph + `.empty-actions` row.
- **Inputs**: `--bg` fill, 1px `--border`, radius 4–6, padding 6px 8px,
  `font: inherit`; focus = `border-color: var(--accent)` (no outline ring).
- **Scrollbars**: styled at the ELEMENT level (`::-webkit-scrollbar`: 8px, transparent track, `--fg` thumb at 28% / 42% hover, the `.wf-scrollbar` thumb opacities, radius 4); never set `scrollbar-color` or a `scrollbar-width` other than `none`, which silently brings the native Windows bar back.
- **Selects / dropdowns**: styled at the ELEMENT level (`select { … }`) so a new
  dropdown is themed the day it is written — same box as an input, plus
  `appearance: none` and a hand-drawn chevron (`--select-arrow`, per theme)
  since the native arrow cannot be themed. Consequences to respect: (a) a
  scoped rule must NEVER re-declare the `background` shorthand or the chevron
  disappears — set `background-color` only, or nothing at all; (b) the right
  padding (24px) reserves the chevron's lane, so a scoped `padding` must keep
  it; (c) the popup list is OS-drawn — `select option { background: var(--bg-2) }`
  is what stops it flashing white. Scoped classes should carry SIZE only
  (`max-width`, `font-size`), never the box.
- **Radios**: styled at the ELEMENT level too (`input[type='radio'] { … }`),
  same reason as `select` -- `accent-color` alone was the previous answer and
  it only repaints the CHECKED dot, so the unchecked state, which is what most
  radios show at rest, stayed native. `appearance: none`, then a 14px disc
  (16px inside a `.field-check` row, whose equal-specificity rule wins on
  source order, so the element block must sit BEFORE `.field-check input`),
  `border-radius: 50%`, `--bg` fill, 1px `--border` ring turning `--accent`
  when checked. The centre dot is a `background-image: radial-gradient` over
  the disc's own fill, for two reasons worth keeping: (a) Chromium renders NO
  generated content inside an `<input>` (a replaced element), so an `::after`
  dot is simply invisible; (b) an inset `box-shadow` ring would force
  hardcoding the PARENT surface colour, and these radios sit on two of them
  (`--bg-2` in a modal, the panel in Settings), so one of the two would show a
  seam. Hover must be guarded by `:not(:checked)`, or a checked radio loses its
  accent border under the cursor; `:disabled` is the shared `opacity: 0.4` +
  `cursor: default`. Focus is NOT redefined here: the global `:focus-visible`
  rule already paints the accent outline and follows the 50% radius. One trap
  when reusing this on another control: `appearance: none` does not clear
  Chromium's UA margin, so `margin: 0` makes the container's `gap`
  authoritative and TIGHTENS any row that was relying on both (`.tc-lead-toggle`
  had to go from 3px to 6px).
- **Collapsible side panels.** The reference implementation is the **Agents
  sidebar** (`.sidebar` / `.sidebar-collapsed`, `Sidebar.tsx`, card
  `079f034d`) — copy that one. It now has two siblings, both built on it: the
  roadmap filter panel (card `7a2e76c6`) and the graph conversation list (card
  `67c21dd5`), which share the rail token `--panel-rail-w` (58px, a sum
  recomputed for a lone control, not a copy of the sidebar's). The filter
  panel's `filterPanelOpen` WAS the PRE-standard pattern this rule replaces —
  it unmounted the panel conditionally, which is exactly what (a) forbids — and
  it is gone from the tree; the history is kept here because it is the clearest
  illustration of why (a) exists. One instance of that pattern is still LIVE and
  is not a sibling of the two above: the graph TIMELINE (`showTimeline` /
  `.graph-timeline` in `GraphView.tsx`), a different panel from the conversation
  list, still mounts conditionally and is still toggled from the floating
  `.graph-zoomctl` toolbar rather than from itself. It is out of scope of the
  cards named here; treat it as the last conversion left, not as a precedent.
  The collapse control lives ON THE PANEL, in the panel's own header,
  never in a distant toolbar. Four consequences, none optional. (a) The panel is
  rendered PERMANENTLY with a modifier class, never mounted/unmounted
  conditionally: a panel that disappears takes its control with it and leaves
  nothing to click to bring it back. (b) Collapsed, it keeps a narrow rail;
  expanded, the label reappears beside the SAME control, at the SAME screen
  position. One control, one position, two states, one gesture to learn.
  (c) The rail's width is not a constant to copy but a SUM to recompute:
  the Agents rail is **70px** (`--sidebar-rail-w`, and it was 58 until the role
  glyph of card `b5ba8cac` added an occupant) because it carries per-row signals
  (status dot, role glyph, team-lead laurel) and not a lone glyph. That
  divergence from `--panel-rail-w`'s 58 is exactly why the two stayed two
  tokens. Read the sum from the token's own comment in `styles.css`, never from
  this paragraph. A rail that leaves
  one pixel of slack overflows the day a scrollbar appears. Size it on its
  widest row, then leave real margin; suppress the scrollbar inside the rail
  (`scrollbar-width: none` + `::-webkit-scrollbar`) since a native bar steals a
  third of it — hiding the bar does not disable wheel scrolling. Anything that
  keeps LOCAL state (a draft in a `useState`) must be hidden with `display:
  none` rather than dropped from the tree, or collapsing silently destroys what
  the operator typed. (d) Corollary: two controls for one state is an
  affordance defect, not a convenience. Genesis, worth more than the bare
  rule: the roadmap filter panel already had a fully wired toggle, but parked
  at the far end of the top bar and showing a CROSS while the panel was open.
  Next to an "Add" button, a cross reads "close the view", not "hide the
  filters", so the operator, who uses that panel daily, asked for a feature
  that already existed. A misplaced affordance is not merely discreet, it is
  misleading. The sign itself stays an SVG glyph of the house family (§5),
  never an emoji — here the diptych pair `GLYPH_ACTIONS.panelFold` /
  `panelUnfold`, drawn as two mirrored entries so the frame and its hinge stay
  put while only the chevron changes direction.
- **Split button** (`.rm-stop-split`, first instance, card `aaf4537d`): two
  `.icon-btn`s in an `inline-flex` span, left face `border-radius: 6px 0 0 6px`,
  right face `0 6px 6px 0` plus `margin-left: -1px` so the two borders merge
  into one control. The right face only FLIPS the mode, it never fires; the
  action that fires is always the glyph currently shown on the LEFT face, so
  the control never asks the operator to remember a hidden state. The modes
  must differ by SHAPE (square stop vs shears), not by colour alone, or the
  control stops being readable in monochrome and for a colour-blind operator.
- **Picker of a coloured choice** (`.wf-lot-trigger`, the lot picker before
  the WORKFLOW title, first instance). When each option carries a colour, a
  `<select>` cannot draw it: the trigger is a compact secondary box naming the
  current choice (stripe, name, `GLYPH_ACTIONS.down` chevron) and opens a
  `ContextMenu` whose entries are a fixed-width check slot, a dot and the
  name. Creation and rename are entries of that same menu, after a separator,
  not buttons beside it. Two choices with the same name take a `--fg-dim`
  suffix (creation day, then time). The lane's own state chips
  (`.wf-lot-state`) and the open-sends band (`.wf-sends`, the
  `.wf-manual-hint` register: 4% tint, 52px clear of the help-fab) sit in the
  same head and under it.
- **Headers of full views** (`.worktrees-head`, `.roadmap-head`,
  `.settings-head`…): flex row, `h2` 15px, actions right-aligned after a
  flex spacer, bottom border.
- **Frame resize handle.** A handle for dragging a panel's edge (e.g. the
  top edge of a stacked panel): the panel is `position: relative`, the handle
  `position: absolute; top/left/right: 0`, 6px thick, `cursor: row-resize` (or
  `col-resize` for a vertical edge), background `var(--accent)` at 0.4 opacity
  on hover. The panel's `overflow: hidden` (needed for its `border-radius: 8px`)
  is why the handle sits flush at `top: 0` rather than straddling the edge with
  a negative margin: a negative-margin handle would be clipped in half by that
  `overflow: hidden`, while a flush absolute box stays entirely inside the clip
  box, so the header does not shift by a pixel — and the clip rounds the
  handle's own ends to the frame's radius, so it reads as part of the frame,
  not as a rectangle glued on top. Moving a handle changes which element owns
  pointer events at that edge: check the header's own controls stay clickable
  along their top edge, not only at their center.
- **Avatar in a terminal frame.** The character window stays transparent and
  DRAWS a dark console frame (`.avatar-frame`: `#181818`, 1px `#333`, radius
  8px, the dark-theme token values, because the avatar document has no
  `data-theme`). Two variants on `.avatar-root[data-frame]`, chosen in the
  Tray: `normal` adds a 16px title bar (`#202020`, mono 10px `--fg-dim` grey)
  reading `❯  kory`, `full` is the backdrop alone. The prompt is U+276F, a
  typographic ornament with no emoji presentation, written as the CSS escape
  `\276F` with `font-variant-emoji: text`. The frame re-declares the dark
  `--avatar-*` palette, so the face never follows a light system theme, and
  the underlay ring takes the frame colour. The whole frame is the grab and
  hover target; only the area outside its rounded corners stays click-through.
- **Avatar background state.** When no model works and background shells or
  sub-agents still run, the face is `fond`: awake (neutral eyes, brows and
  mouth, `--avatar-ink`, never `--avatar-dim`), no gaze and no loop, so it
  reads apart from the scanning `travaille` mask and the dim sleeping one. The
  Deck's pill is a hollow `--avatar-work` ring (`.avatar-pill.is-background`,
  `paint-order: normal` so the whole stroke shows); the filled green pill stays
  reserved for a model turn, and the gold halo for a session waiting on the
  operator. Every other condition outranks it: outage, claim, stopped or
  rate-limited session, unread mail, then work.
  The counts follow the tile's turn signals, so the state can be stale or
  missing in four cases: the turn that wakes a session when a shell ends is
  interrupted (the count holds until the next main turn ends); a shell is
  stopped without waking its session; the tile is sandboxed, or its CLI is too
  old to report counts (no count, so the mask sleeps); a shell started by a
  sub-agent is not counted.

## 5. Iconography — the Greek glyph set

**Rule zero: the UI never uses emoji.** Every icon — rail destinations, action
buttons, badges, kind marks — is a hand-drawn SVG glyph from
`desktop/src/renderer/src/components/icons.tsx` (no emoji, no icon font, no
external set). Four registries cover every need; pick from them before drawing
anything: `GLYPHS` (view destinations), `GLYPH_ACTIONS` (generic actions),
`GLYPH_BADGES` (identity/state marks), `GLYPH_KINDS` (roadmap types). The only
tolerated non-SVG icons are abstract typographic characters (`✴ ◆ ✦ ⌂ ◇ ⎇ ›`)
in contexts where SVG cannot render (see the JSX/string rule below).

Visual language: **VS Code activity-bar contrast, Greek-glyph metaphors**
(Κορυφαῖος, the chorus leader — temple, theatre mask, armillary sphere,
scroll, labyrinth, constellation, olive branch, volumen, winged tablet,
caduceus, wax tablet with its stylus (the operator notes: a bare tablet, no
wings, so it never reads as the companion), laurel, scales of Themis, xiphos, clepsydra, Olympic torch; git
keeps the universal branch graph). When adding a NEW icon, propose a metaphor
from this world first, and fall back to the universal shape only when the
mythological reading would hurt recognition (the SCM branch-graph precedent).

Rules for drawing a NEW glyph (follow them or the set stops looking like one
hand drew it):

0. **A glyph is a JSX ELEMENT, not a component**: `const IconX = (<Svg>…</Svg>)`,
   registered as `IconX` and rendered `{GLYPH_BADGES[key]}` — never `<Glyph />`.
   Writing it as a function typechecks in isolation and fails only at the call
   site, with a misleading "not a valid JSX element type".
1. Inline `<svg viewBox="0 0 24 24">` through the local `Svg` wrapper:
   `fill="none" stroke="currentColor"`, `stroke-width 1.5`, round caps/joins.
   Sizing/layout live in CSS, never in the SVG. **The `width="20"` on the
   wrapper is NOT the rendered size and never the number to use in width
   arithmetic**: `svg.glyph { width: 1em }` (`styles.css`) wins, and `:root` is
   fixed at 13px, so a glyph renders **13x13** and an `.icon-btn` holding one
   measures 33px border-box (13 + padding 9+9 + border 1+1). Reading the
   attribute instead inflates every rail sum by 7px. One sanctioned exception:
   the sidebar row counts (`.row-count`) draw their glyph at 11px, and 10px in
   the filled pill, because at 13px the pair no longer fits a 260px row that
   also wears the laurel, a role and the lock.
2. **Stroke-only.** The single allowed fill is the small `Dot` accent
   (constellation stars, ellipsis). Never hardcode a colour — `currentColor`
   is what makes the dim/active/hover states and the glow work for free.
   Two sanctioned data-fill exceptions, both clipping a translucent rect
   inside the glyph's own silhouette:
   - fill LEVEL encodes live data (the amphora gauge, `AmphoraGauge`) — the
     colour rides `currentColor` via tone classes
     (`.usage-ok/.usage-warn/.usage-hot`), never a hex in the SVG;
   - fill PRESENCE encodes a blocking state (the sandbox pithos,
     `PithosGlyph`, amber inside when the shared auth volume has no Claude
     credentials, so agents cannot spawn). Here the strokes must keep the
     rail's dim/active tone while only the inside changes, so `currentColor`
     cannot carry it: the rect takes a class the stylesheet colours
     (`.glyph-fill-warn`, amber `#e0b341` per §2) — still no hex in the SVG.
3. Keep ~1.5–2px of margin inside the 24-grid, centre optically, prefer
   primitive shapes (`path`/`circle`/`rect`) with round numbers.
4. Pick a metaphor consistent with the mythology (when it stays readable —
   SCM's branch graph beats lore) and register the glyph in `GLYPHS`
   (`Record<GlyphName, …>`: adding a `DeckView` without a glyph is a compile
   error).
5. **A glyph is judged at 13px or not at all.** It is drawn on a 24 grid and
   rendered at 13 (rule 1), and a drawing that reads at 24 fails at 13 in three
   measured ways that no amount of tuning at full size reveals. Measured
   2026-08-27 on card `b5ba8cac`: 3 of 6 new glyphs failed the first pass and
   were redrawn.
   - **It becomes a LETTER.** An upright hammer (head bar + shaft) reads as a
     capital **T**; dividers with a hinge bar read as a capital **A**. This is
     the worst failure in an icon set, because the eye parses it as text. Fix by
     breaking the symmetry (tilt the object 45°) or by changing metaphor.
   - **Concave curves fill in.** Strands sagging toward an anchor (quadratic `Q`
     with an inward control point) merge into a blob. Use circular `A` arcs
     bulging AWAY from the anchor; they keep their gap.
   - **Two glyphs converge.** Circle plus tail (Ariadne's clew) reads as the
     search magnifier. Fix by adding the convention the metaphor owns (winding
     arcs inside the ball) and by mirroring the composition.
6. **Fusing two ideas: find the shared primitive, do not compromise.** Asked
   for a funnel ("filter") fused with a hamburger ("fold this panel"),
   `IconMenu` was already `M4.5 7h15 M4.5 12h15 M4.5 17h15`, three equal bars,
   and a funnel IS those bars with a taper. The compromise did not exist; it was
   one drawing all along. Keep the taper FRANK (10 → 6 → 2): halved, it falls
   back to a bare hamburger, which says "a list", not "this panel folds".
7. **Two states = one constant OBJECT + one directional SIGN, drawn as two
   glyphs, never `transform: scaleX(-1)`.** Mirroring slides the hinge to the
   other side, so the eye reads a DIFFERENT panel instead of the same one
   changing direction. The object says WHAT folds, the chevron says the
   GESTURE, which is why reusing the pair's chevron keeps the gesture identical
   across panels while the object legitimately differs. Reusing that chevron
   means the same relative segments TRANSLATED, not the literal path string: the
   `panelFold` chevron sits inside a frame reaching x=20.5, so pasted into a
   frameless glyph it ends the composition at 16.5 in a 24 box and renders
   visibly small and left-heavy beside its rail neighbours.
8. **A "one leader + N followers" mark drawn FRONTALLY reads as a PAW PRINT**,
   and no amount of tuning removes it (discs to capsules, arc widened,
   flattened, gaps increased: four attempts, all refused). Two properties
   produce the signal and breaking either is enough: N small shapes ABOVE a
   large one centred at the bottom, and the small ones on a curve convex upward.
   Turn the axis instead: profile view, leader LEFT, followers on a vertical arc
   RIGHT opening toward him. **Render monochrome, flat fill, on mid-grey FIRST.**
   Colour hides this class of defect entirely at large sizes, and the mono
   pass is what delivers the verdict.

**Badge glyphs** (`GLYPH_BADGES`) mark identity/state, never actions: laurel
crown = team lead, scales of Themis = judge, crossed xiphos = battle,
clepsydra = waiting (rate-limit, queue), head profile = the operator's graph
node, Olympic torch lit/out = remote link reconnecting/gone, plus universal
marks (lock, warning, gear, capsa = workspaces, paperclip, archive, star,
checkboxes). The filled star also marks the agent's recommended answer
chip, in `--recommend` (§2). **Kind marks** (`GLYPH_KINDS`) are the roadmap types (4-point
star, scarab, brick wall, oil lamp, broom), each tinted by a
`.kind-glyph-*` class so the kanban keeps colour scanning. Provider sigils
(`✴ ◆ ✦ ⌂ ◇`) stay typographic characters: abstract, monochrome, and they
must survive string contexts (`<option>`, concatenated labels) where SVG
cannot go — that is the rule: JSX context → glyph, string context →
character. `ContextMenu` labels accept JSX for this reason.

**Action glyphs** (`GLYPH_ACTIONS`): generic UI actions (close, edit, trash,
refresh, search, copy, plus/minus, fit, back/forward, up/down, camera, target,
code, external…) share the same stroke language but stay universal shapes — the
mythology is reserved for destinations (rail `GLYPHS`) and identity moments
(the snippets thunderbolt). Sizing: `svg.glyph` renders at **1em**, so a glyph
inherits its host button's font-size exactly like the text character it
replaced — set the button's `font-size`, never the SVG's. Never leave a raw
character (`✕`, `⟳`, emoji) in a button: pick from `GLYPH_ACTIONS` or add one
following the rules above. `up`/`down` move a row inside an ordered list (the
Skills command lists); they are the back/forward chevrons turned a quarter and
drawn as their own paths, never `transform: rotate()`, for the reason of rule 7.

**Attention glow** ("fantasy glyph"): a rail entry with `.is-glowing` pulses
its glyph — gold halo `var(--glow)` + a subtle accent-blue inner sheen
(`glyph-glow` keyframes; static fallback under `prefers-reduced-motion`).
Semantics: *an agent/the supervisor awaits the operator* (inbox draft,
running companion). The colour is user-configurable in Settings > Appearance
(`AppConfig.glowColor`, sanitized to hex by `sanitizeGlowColor`, applied as
an inline `--glow` on `<html>` by App.tsx; `''` = theme default
`DEFAULT_GLOW` in `shared/palette.ts`).

## 6. Checklist when adding / modifying UI

1. Reuse an existing archetype/primitive; only add a new CSS class when no
   recipe fits, and derive it from the tokens above.
2. No control left native — `<button>`, `<select>`, `<input>`, `<textarea>`,
   checkbox alike (§3). Buttons take an archetype class or a styled container;
   everything else must be covered by an element-level rule. Always define
   hover + disabled states. Open the view in the app and look for the tell:
   a square white box or a grey OS button means the rule is missing.
3. Blue = validate, orange = restore, red = destroy. Check the colour matches
   the meaning, not the other way round.
4. Test both themes (`data-theme` dark/light): no hardcoded greys/whites
   outside the semantic colours listed here.
5. User-visible labels go through i18n (`useT()`): add the key to
   `desktop/locales/en.json`, `desktop/locales/fr.json` AND `EN_DEFAULTS` in
   `desktop/src/main/i18n.ts` (parity is test-enforced).
6. New rules go in `desktop/src/renderer/src/styles.css`, in the section
   commented for the component you touch (create a `/* ---------- X */`
   section if needed) — keep the file's comment style.
7. **Never an emoji.** Any icon need goes through the glyph registries of
   `icons.tsx` (§5) — reuse first, draw a new Greek-styled glyph second;
   an emoji character in JSX is a bug, like a bare `<button>`.
