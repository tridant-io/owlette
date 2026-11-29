---
name: owlette
description: mission control for unattended machines
colors:
  signal-cyan: "oklch(0.75 0.18 195)"
  signal-cyan-bright: "oklch(0.80 0.20 195)"
  signal-cyan-dim: "oklch(0.45 0.10 195)"
  signal-cyan-ink: "oklch(0.15 0.02 195)"
  sodium-amber: "oklch(0.72 0.16 55)"
  sodium-amber-bright: "oklch(0.78 0.18 55)"
  sodium-amber-dim: "oklch(0.45 0.10 45)"
  console-navy: "oklch(0.145 0.03 250)"
  sunken-navy: "oklch(0.19 0.04 250)"
  popover-navy: "oklch(0.205 0.04 250)"
  panel-navy: "oklch(0.23 0.04 250)"
  input-navy: "oklch(0.25 0.06 250)"
  control-navy: "oklch(0.269 0.05 250)"
  hairline-blue: "oklch(0.35 0.08 250)"
  readout-white: "oklch(0.985 0.01 250)"
  muted-steel: "oklch(0.708 0.05 250)"
  alarm-coral: "oklch(0.704 0.191 22.216)"
  online-green: "oklch(0.723 0.219 149.579)"
  offline-red: "oklch(0.577 0.245 27.325)"
  warning-yellow: "oklch(0.795 0.184 86.047)"
  critical-red: "oklch(0.637 0.237 25.331)"
  band-calm-emerald: "rgb(16, 185, 129)"
  band-steady-violet: "rgb(139, 92, 246)"
  band-working-sky: "rgb(14, 165, 233)"
  band-strained-amber: "rgb(245, 158, 11)"
  band-critical-red: "rgb(239, 68, 68)"
  day-paper: "oklch(0.975 0.006 250)"
  day-panel: "oklch(0.995 0.002 250)"
  day-sunken: "oklch(0.962 0.008 250)"
  day-control: "oklch(0.94 0.012 250)"
  day-hairline: "oklch(0.88 0.016 250)"
  day-ink: "oklch(0.21 0.03 258)"
  day-slate: "oklch(0.42 0.032 256)"
  day-signal-cyan: "oklch(0.48 0.105 218)"
  day-amber: "oklch(0.56 0.15 52)"
typography:
  display:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 5vw + 1rem, 4.5rem)"
    fontWeight: 700
    lineHeight: 1.1
    letterSpacing: "-0.025em"
  section:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(1.75rem, 3vw + 0.5rem, 2.5rem)"
    fontWeight: 600
    letterSpacing: "-0.025em"
  headline:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.875rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.43
  control:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: 1.43
  label:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.33
  readout:
    fontFamily: "Geist Mono, ui-monospace, Cascadia Mono, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.33
  micro:
    fontFamily: "Geist Mono, ui-monospace, Cascadia Mono, Consolas, monospace"
    fontSize: "0.625rem"
    fontWeight: 400
    letterSpacing: "0.05em"
rounded:
  sm: "2px"
  md: "4px"
  lg: "6px"
  xl: "10px"
  full: "9999px"
spacing:
  "1": "4px"
  "2": "8px"
  "3": "12px"
  "4": "16px"
  "6": "24px"
  "8": "32px"
components:
  button-primary:
    backgroundColor: "{colors.signal-cyan}"
    textColor: "{colors.signal-cyan-ink}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-outline:
    backgroundColor: "{colors.input-navy}"
    textColor: "{colors.readout-white}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-secondary:
    backgroundColor: "{colors.control-navy}"
    textColor: "{colors.readout-white}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.readout-white}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-destructive:
    backgroundColor: "oklch(0.704 0.191 22.216 / 0.6)"
    textColor: "#ffffff"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  input:
    backgroundColor: "oklch(0.25 0.06 250 / 0.3)"
    textColor: "{colors.readout-white}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "4px 12px"
    height: "36px"
  card:
    backgroundColor: "{colors.panel-navy}"
    textColor: "{colors.readout-white}"
    rounded: "{rounded.xl}"
    padding: "24px"
  badge:
    backgroundColor: "{colors.signal-cyan}"
    textColor: "{colors.signal-cyan-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    padding: "2px 8px"
  status-offline:
    backgroundColor: "{colors.offline-red}"
    textColor: "#ffffff"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    padding: "2px 8px"
  menu-surface:
    backgroundColor: "oklch(0.269 0.05 250 / 0.85)"
    textColor: "{colors.readout-white}"
    rounded: "{rounded.md}"
---

# Design System: owlette

## Overview

**Creative North Star: "Mission Control"**

owlette is a console for watching machines nobody is sitting in front of. the screen is a deep navy room, telemetry is the decoration, and one cyan signal marks what is live, interactive or needs you. everything else steps back. density is high on purpose: an operator scans tens of machines at once, so the type is small, the controls are compact, and every row carries five readouts before it carries any ornament.

the personality sits in a few precise mechanics, not in decoration: a hover fill that sweeps left to right like a highlighter, the owlette eye that powers on at first paint, a feather that falls while data loads, a line graph that plots itself. the blueprint and dot grids are the room's walls. they sit at low opacity behind everything and never compete with data.

owlette has two themes: dark, the night shift and the brand default, and light, the same room by day. the theme follows the visitor's OS preference, and a signed-in user can pin dark or light under appearance in their profile. dark is the fallback whenever there is no signal: the server renders `<html class="dark">`, so a page with no script still opens in the dark room.

**Key Characteristics:**
- deep navy surfaces in one hue family (250), separated by lightness steps, not by colour
- signal cyan is the only interactive accent; sodium amber is the rare warm counterpoint
- dense telemetry: 12–14px type, 36px controls, usage-coloured bars and sparklines inside rows
- Geist for everything, Geist Mono for readouts, commands and identifiers
- all copy lowercase
- motion is functional and directional: sweeps run left to right, pages fade in row by row from the top, and everything stops under reduced motion

## Colors

a cool, near-monochrome navy console lit by one cyan signal and an occasional amber lamp. status and load colours form their own vocabulary on top.

### Primary
- **Signal Cyan** (`signal-cyan`): primary buttons, focus rings, links, selected checkmarks, the landing CTA, and inline code inside hoot answers. it means "live, interactive, yours to act on". `signal-cyan-bright` is its hover step. `signal-cyan-dim` is for quiet cyan structure such as accent grid lines and tinted borders. text on a cyan fill is `signal-cyan-ink`, never white.

### Secondary
- **Sodium Amber** (`sodium-amber`): the warm counterpoint, used sparingly on the landing page (section eyebrows, "attention" states in the display mock-ups) and wherever something warm has to stand apart from the cyan. `sodium-amber-bright` and `sodium-amber-dim` are its hover and quiet steps. the code also defines an `--accent-coral` (oklch 0.70 0.14 30), used in 6 files; treat it as part of the amber family rather than a third accent.

### Neutral
- **Console Navy** (`console-navy`): the page. carries the 20px cyan dot grid on `body`.
- **Sunken Navy** (`sunken-navy`): wells and inset regions inside cards, such as metric strips and chart backgrounds.
- **Popover Navy** (`popover-navy`): popovers and the sidebar.
- **Panel Navy** (`panel-navy`): cards and the machine panels. the main "object" tone.
- **Input Navy** (`input-navy`): input fields (at 30%) and outline buttons (full strength).
- **Control Navy** (`control-navy`): secondary buttons, muted fills, and the frosted menu surface.
- **Hairline Blue** (`hairline-blue`): every border and divider, the accent tint, and the scrollbar thumb.
- **Readout White** (`readout-white`): primary text, very slightly blue.
- **Muted Steel** (`muted-steel`): secondary text, metadata, units, placeholder text, breadcrumb separators.

### Light (day)
the same room by day: cool paper with a faint hue-250 cast, white panels, and navy ink. depth works the same way as at night: surfaces step by lightness inside one hue. the page is the darkest plane and panels sit a step above it.
- **Paper** (`day-paper`): the page, with the dot grid at low opacity.
- **Panel** (`day-panel`): cards and popovers.
- **Raised** (`raised`): dialogs and the app's menus. by day it is the brightest panel, so what floats comes forward. at night it is the control navy step. every dialog takes it from the primitive, never per dialog.
- **Sunken Paper** (`day-sunken`): wells inside cards.
- **Control Paper** (`day-control`): secondary buttons and muted fills.
- **Hairline** (`day-hairline`): borders and dividers.
- **Navy Ink** (`day-ink`): primary text.
- **Slate Ink** (`day-slate`): secondary text. it clears 4.5:1 on every light surface, and still clears it at 80% opacity on a card.
- **Deep Signal Cyan** (`day-signal-cyan`): the light theme's signal. signal cyan itself can't carry text on white (about 2:1), so day uses a deeper cyan that clears AA as a link, on its own 10–15% tint and as a fill under white text. it keeps the one-signal meaning.
- **Burnt Amber** (`day-amber`): sodium amber deepened to read on paper.
- **The Lamp** (`header-glow`): the one warm light by day, a desk lamp on in a bright room. it is a soft warm pool under the page header that fades into the paper. header surfaces near it catch it through the `header-lit` utility: a short warm falloff and a bright top edge, as if the surface were faintly reflective. at night the glow is a cool lift and `header-lit` is inert.
- **Copper Eye** (`--eye-*`): by day the owlette eye is a deep copper bead, lit from the centre out to a copper edge, with no dark band and no rim. at night it is the original mark, a light falling off into the dark.

status colours come from token families rather than raw palette classes: `danger`, `warning`, `success` and `info`, each with `-surface`, `-border`, `-solid` and `-solid-foreground`. charts and load bars use `--band-*` and `--series-*`. every family is defined for both themes in `web/app/globals.css`, and `web/__tests__/styles/theme-contrast.test.ts` holds both themes to WCAG AA.

`danger-bright`, `info-bright` and `series-display-bright` are hover steps, like `sodium-amber-bright`: the text colour of a highlighted menu row or select option, and of a hovered `ghost-destructive` or `row-destructive` button. at night the hover sweep lifts the surface enough that the base tones fall under AA (danger to 3.6:1 on a menu), so each step keeps its hue and is lighter. by day each one equals its base.

### Status and load
- **Online Green** (`online-green`): the online dot.
- **Offline Red** (`offline-red`): the offline pill and the restarting / shutting-down countdown pill (which pulses).
- **Alarm Coral** (`alarm-coral`): the themed destructive token. destructive buttons use it at 60%.
- **Warning Yellow / Critical Red** (`warning-yellow`, `critical-red`): temperature readouts that have crossed a threshold. a normal temperature gets no colour at all.
- **Usage bands**: a 0–100% load maps to five hues kept deliberately far apart: under 30 `band-calm-emerald`, under 50 `band-steady-violet`, under 70 `band-working-sky`, under 85 `band-strained-amber`, otherwise `band-critical-red`. the single source is `web/lib/usageColorUtils.ts`.

### Named Rules
**The One Signal Rule.** cyan means interactive or live. don't use it for decoration, headings or illustration fills, or it stops meaning anything.

**The Same Room Rule.** light is not a second brand. it is the same console in daylight: the same hue family, the same one signal, the same depth by lightness. no grey shadcn neutrals and no new accent.

**The Colour Is an Alarm Rule.** colour on a readout is reserved for crossed thresholds. normal values stay readout white, so a wall of numbers can't hide the one that matters.

**The One Hue Rule.** every navy surface sits at hue 250. drifting hue between near-identical darks reads as a white-balance error, not depth.

## Typography

**Display Font:** Geist (with ui-sans-serif, system-ui, "Segoe UI")
**Body Font:** Geist
**Label/Mono Font:** Geist Mono (with ui-monospace, "Cascadia Mono", Consolas)

**Character:** one neutral grotesque does every job. Geist reads as engineered rather than friendly, and weight and tracking do the hierarchy work. Geist Mono marks things a machine said: commands, IDs, API snippets, panel labels.

### Hierarchy
- **Display** (700, fluid 40→72px, line-height 1.1, tight tracking): the landing hero headline only.
- **Section** (600, fluid 28→40px, tight tracking): landing section headlines. its partner is a light-weight (300) muted subheadline, fluid 16→20px.
- **Headline** (700, 24px below `md`, 30px from `md` up, tight tracking): page titles in the app ("welcome to owlette!").
- **Title** (600, 20px): section and dialog titles. dialogs and the admin panel's sections take its 18px step: `SECTION_TITLE_CLASS` (`web/components/admin/Panel.tsx`), which still sits clearly above the 14px setting labels under it. card titles are 600 at leading-none.
- **Body** (400, 14px, line-height 1.43): default UI text. text inputs render at 16px below `md` and 14px from `md` up.
- **Control** (500, 14px): button and tab labels.
- **Label** (500, 12px): the most-used size in the app. metadata, badges, units, table detail lines.
- **Readout** (Geist Mono 400, 12px): command output, IDs, API examples, versions.
- **Micro** (Geist Mono 400, 10–11px, 0.05em tracking, uppercase): mock-up panel captions on the landing page. never body text.

### Named Rules
**The No Orphans Rule.** headings use `text-wrap: balance`, and paragraphs and list items use `text-wrap: pretty`. this has been a platform rule since 2026-08-13.

**The Tabular Rule.** tables and readouts use tabular figures so columns of numbers align as they update.

**The Lowercase Rule.** every user-facing string is lowercase, except acronyms (CPU, GPU, API), proper nouns and user-entered strings. type hierarchy never leans on capitalisation.

## Layout

the app is a full-width console capped at `max-w-screen-2xl` (1536px). a 56px header with a bottom hairline holds a breadcrumb trail (owlette / site ▾ / page ▾) and collapses to a drawer under `md` (768px). page content stacks a headline row with summary stats on the right, then a toolbar row, then the data surface. the machines view switches between a dense table (`table-layout: fixed`, a fixed 72px status column) and a card grid.

spacing follows Tailwind's 4px scale. inside cards, gaps are tight (4–12px) and rows sit flush with hairline dividers. between page sections the gaps open to 24–32px. the landing page uses fluid section padding (64→128px block) and a fluid container (`min(100% - 2rem, 80rem)`). breakpoints are Tailwind's defaults (640 / 768 / 1024 / 1280 / 1536).

**The Flush Row Rule.** telemetry rows stack edge to edge inside their card, separated by hairlines, not gaps. whitespace belongs between objects, not inside a readout.

## Elevation & Depth

depth is tonal. surfaces step up in lightness within hue 250: page 0.145 → sunken 0.19 → popover 0.205 → card 0.23 → control 0.269. machine headers use `card-header`, so a header reads as distinct from its content. at night it is a 30% mix of sunken into the page tone. by day it is lit, midway from the sunken body up to the card, and catches the lamp. shadows appear only on things that float above the page.

### Shadow Vocabulary
- **Floating panel** (`box-shadow: 0 25px 50px -12px` in `--elevation-shadow`, plus a 1px `--elevation-ring`, on `--raised`: opaque by day, 85% with `backdrop-filter: blur(8px)` at night): dropdowns, popovers, the site switcher. the single source is `MENU_SURFACE` (`web/components/PageHeader.tsx`, mirrored in `desktop/src/lib/surfaces.ts`).
- **Dialog** (`shadow-lg` on `--raised`, over a 50% black overlay with a 4px backdrop blur): modals. the overlay takes the smaller blur step so it reads like the menus.
- **Resting hint** (`shadow-xs` / `shadow-sm`): outline buttons, inputs and cards. barely visible on navy, so treat it as residue, not structure.

### Named Rules
**The Shadows Float Rule.** a surface at rest gets no structural shadow. shadow plus hairline ring is the signature of "this is above the page".

**The Brightest Is Selected Rule.** emphasis is brightness in both themes. a hovered, open or selected row is the brightest thing in its list. by day that means resting rows sit a step down and the open one is lifted to white, never greyed.

**The No Twin Fills Rule.** never place two large flat fills a hair apart in lightness against a shared hard edge. it reads as a mistake, not depth. to get a darker region, use a vignette that fades to `--card-recessed` with no boundary line (as on the auth brand panel).

## Shapes

corners are small and engineered. the base radius is 6px (`--radius: 0.375rem`). buttons, inputs and menu items use 4px (`rounded-md`), dialogs 6px, cards and machine panels 10px (`rounded-xl`). badges and status pills are fully round, and so is the online dot. borders are 1px hairlines in hairline blue everywhere. a 2px (list) or 4px (card) usage-coloured bar runs down the left edge of each telemetry cell. the scrollbars are thin and navy, with a 6px-radius thumb.

## Components

### Buttons
quiet and precise. the fill is flat at rest and wakes up with a directional sweep.
- **Shape:** gently squared (4px). default height 36px, small 32px, large 40px, and extra small 28px for a toggle inside a segmented control. icon buttons are square at the default, small and large heights.
- **Primary:** signal cyan fill, cyan-ink text, control type.
- **Hover / Focus:** `.btn-sweep` draws a translucent tint across the button from left to right over 200ms (`cubic-bezier(0.4, 0, 0.2, 1)`), and on exit the tint keeps travelling right. the tint is a scrim, not a colour: blue (`oklch(0.62 0.16 250)` at 26%) in dark mode, so it brightens any base without fighting it. keyboard focus adds a faint ring on top of the sweep (see Keyboard Focus). a button that opens a menu, popover or dialog stays swept while it is open, as a sub-menu's trigger does. the header's site, page, help and user triggers are ghost buttons too. disabled sits at 50% opacity.
- **Outline:** input-navy fill with a hairline-blue border. never revert it to the old `--input` border, which is invisible on a card.
- **Secondary / Ghost:** control-navy fill, or no fill. ghost picks up only the sweep tint, except as a toggle that is on (`aria-pressed`), which takes the accent fill.
- **Destructive:** alarm coral at 60% with white text. `ghost-destructive` is a red glyph with no fill, for icon-only deletes.
- **Tinted:** `outline-destructive`, `outline-accent`, `outline-warm`, `outline-warning`, `ghost-accent` and `ghost-warning` keep a red, cyan, warm or warning label on the sweep, at its hover step where the colour has one. a call site sets only its resting fill and border, never a `hover:bg-*`; a source guard (`web/__tests__/styles/no-button-hover-overrides.test.ts`) holds that.
- **Link:** opts out of the sweep and uses the highlighter link below.
- **Icon-only:** always `IconButton` (`web/components/ui/icon-button.tsx`). its `label` is required and becomes both the accessible name and the tooltip, and it defaults to `type="button"` so it never submits a form by accident.

### Keyboard Focus
- **Default:** keyboard focus is deliberately quiet: a 1px outline at 30% alpha (`oklch(0.5 0.15 250 / 0.3)`) at a 2px offset, buttons add a faint 1px `--ring` at 20% plus the sweep fill, inputs keep their 3px ring at 50%, and menu and listbox rows use their highlight fill. there is no strong focus ring anywhere.
- **Launch mode toggle:** its segments draw no focus outline. owner call on 2026-11-20: outlines are for form fields. whether that reaches other buttons is still open.
- **Dialog open:** radix's auto-focus counts as keyboard focus in chromium, even after a click, so a dialog whose first control is a button, a switch, a select or a nav row opens with that control outlined. account settings and the desktop app's dialogs focus the dialog itself instead (`onOpenAutoFocus`, with `outline-none` on the content); tab still starts at that control. a dialog that opens on a text field keeps radix's default.
- **Clipping:** a box that scrolls or clips, flush with a control, cuts the ring off. give it an inline gutter cancelled by a negative margin (`-ml-1 px-1`, or `DialogBody`), and scroll padding (`scroll-py-1`) where tabbing scrolls a control in.

**The Quiet Focus Rule.** focus stays subtle: no full-strength or inset cyan ring on any surface. owner call on 2026-10-02, after a 2px ring added for wcag 1.4.11 read as a box drawn over the ui. the quiet outline measures about 1.3:1, under that criterion's 3:1, and the trade is deliberate. reopen it only with the owner.

### Links
- **Highlighter sweep** (`.hl-link`): links never underline. on hover a selection-style cyan fill sweeps in from left to right, and each glyph flips to navy as the edge crosses it. `.hl-link-muted` (footer) and `.hl-link-plain` (body-text rest colour) change only the palette.

### Chips / Status
- **Status:** online is a 10px green dot with a tooltip. offline is a solid red pill. restarting and shutting down are red pills with an icon and a pulsing `mm:ss` countdown.
- **Badges:** fully round, 12px medium, in the primary, secondary, destructive and outline variants.
- **Metric toggles** (machine detail): small outline chips with a coloured series dot. the active chip takes a tinted fill.

### Cards / Containers
- **Corner Style:** 10px.
- **Background:** panel navy, with sunken-navy wells for metric strips and charts.
- **Shadow Strategy:** none structural (see Elevation & Depth).
- **Border:** 1px hairline blue.
- **Internal Padding:** 24px for generic cards. machine panels run tighter, with flush rows.

### Inputs / Fields
- **Style:** a 30% input-navy fill, a 1px border, 4px radius, 36px tall.
- **Focus:** the border goes cyan, with a 3px cyan ring at 50%.
- **Error:** a destructive border plus a 3px destructive ring that stays visible after blur, so an invalid field can be found at a glance. native date and time pickers follow `color-scheme` per theme.
- **Switches:** on web, a setting's switch sits in a `SwitchRow` (`web/components/ui/switch-row.tsx`): the switch first, its label right beside it and an optional line under the label, never pushed to the far side of its panel (owner call on 2026-11-28). a table's switch column comes first, beside the name it is for (admin → swoop). a list card's switch leads it on the name's line, with the card's buttons left at the far end (alert rules, webhooks). a compact toolbar toggle (show deleted accounts, auto-restore) leads with its switch, its short label right after it. `web/__tests__/styles/switch-first.test.ts` fails a switch, or the lone cell or wrapper holding it, that comes after anything in its row, and a row that spreads it with `justify-between`.

### Navigation
- **Header:** 56px, console-navy, bottom hairline. it holds the owlette eye mark plus the word "owlette", then `/`-separated breadcrumbs in muted steel. the site and page crumbs open frosted dropdowns. the active page shows in readout white with its lucide icon. under `md` the crumbs collapse into a drawer.

### Telemetry Row (signature)
the machine panel's metric strip, one row each for cpu, ram, disk, gpu and network. a usage-band bar runs down the left edge, a label and device name sit in muted steel, the value is bold in readout white, and units and secondary values are muted. a sparkline fills the row behind the numbers. temperatures take colour only past a threshold. the list view repeats the same anatomy per column with a 2px bar.

### Loading (signature)
the signature loaders: charts plot a miniature line graph on a loop (2.4s), and boot and long loads show the falling feather (two mirrored feathers on a pendulum glide, phase-locked half a cycle apart). inline actions use a small spinning loader icon.

## Do's and Don'ts

### Do:
- **Do** route every interactive or live state through signal cyan, and keep it off everything else.
- **Do** separate surfaces by lightness steps within hue 250 and hairline-blue borders.
- **Do** colour a readout only when it crosses a threshold, using the usage bands or the warning/critical temperature colours.
- **Do** standardize button styling in `web/components/ui/button.tsx` variants. hover feedback comes from `.btn-sweep`, not per-instance `hover:bg-*`.
- **Do** let a menu row or select option highlight through `.menu-sweep` alone: no flat `focus:bg-*` fill, and a tinted row's highlighted text takes its `-bright` step.
- **Do** use `MENU_SURFACE` for any floating menu, on web and desktop alike.
- **Do** define every new colour token in both the `:root` (light) and `.dark` blocks of `globals.css`. the contrast test fails if a dark token has no light value.
- **Do** use `IconButton` for every icon-only control, with a lowercase label that names the action.
- **Do** honour `prefers-reduced-motion`: every new animation needs a reduced-motion path that ends in its final state.
- **Do** keep `desktop/src/globals.css` in step with web. the two share every token and value, and the desktop design-system test fails if a dark token has no light value.

### Don't:
- **Don't** hardcode colours in components. use the theme tokens. existing raw Tailwind status classes (`red-600`, `green-500`, `amber-*`) are incumbent debt, not precedent.
- **Don't** underline links or give them `hover:text-*`. the highlighter sweep owns link hover.
- **Don't** put structural shadows on resting cards or panels.
- **Don't** place two near-identical flat fills against a shared hard edge.
- **Don't** add a second interactive accent or another icon library. lucide-react is the only icon set.
- **Don't** write title-case or sentence-case UI copy.
- **Don't** add a strong or inset focus ring. the owner rejected it on sight (2026-10-02).
- **Don't** reach for raw tailwind palette classes (`text-red-400`, `bg-white`, `text-white`). they look right in one theme only. use the token families.
