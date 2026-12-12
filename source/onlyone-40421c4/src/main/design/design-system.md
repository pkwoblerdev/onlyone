<!-- SPDX-License-Identifier: Apache-2.0 -->
# onlyone Design System

Original design system specification for `onlyone` (`Apache-2.0`). All UI surfaces, renderer pages, and Design Components derive their visual tokens from `src/renderer/tokens.css`.

## 1. Core Principles

- **Content before ornament:** Establish a clear reading order—primary heading, core data or control, and supporting metadata. Avoid decorative filler cards, synthetic counters, or placeholder copy presented as real metrics.
- **One source of truth:** Never hardcode hex colors, font stacks, radii, or spacing literals in feature stylesheets when a token exists in `tokens.css`.
- **Honest interaction:** Every visible button, link, and input must have a defined state transition (`default`, `hover`, `active`, `focus-visible`, `disabled`) and a real handler or explicit prototype label.
- **Anti-AI-slop discipline:**
  - Do not use generic purple/cyan neon gradients, ambient glow blobs, or gradient-clipped headings as a substitute for layout hierarchy.
  - Do not wrap websites or landing pages in a mobile phone frame; reserve `390×844` phone shells strictly for `kind: 'app'` mobile screens.
  - Avoid uniform card grids with identical padding and borders when typographic scale, alignment, and whitespace can carry the structure.

## 2. Color Palette & Surface Roles (`tokens.css`)

`onlyone` uses a warm graphite dark theme as its primary surface and a paired light theme via `:root[data-theme="light"]`.

### Surfaces
- `--bg` (`#1c1917`): Primary application canvas.
- `--bg-sunken` (`#171412`): Recessed containers, code blocks, and input wells.
- `--bg-sidebar` (`#211d1a`): Navigation rail and secondary structural panes.
- `--bg-raised` (`#27231f`): Elevated cards, popovers, and panels.
- `--bg-hover` (`#2c2724`) / `--bg-active` (`#36312c`): Interactive row and item states.
- `--bg-chip` (`#322d29`): Compact tags, capability chips, and inline pills.

### Ink & Contrast
- `--ink` (`#f5f2ef`): Primary text and headings (15.7:1 on `--bg`).
- `--ink-2` (`#d6d0ca`): Secondary body text (11.4:1 on `--bg`).
- `--ink-3` (`#aaa29a`): Supporting descriptions and labels (7.0:1 on `--bg`).
- `--ink-4` (`#958d85`): Muted metadata (5.4:1 on `--bg`; do not place on `--bg-active`).
- `--ink-disabled` (`#5f5852`): Disabled controls only.

### Borders & Dividers
- `--line-subtle` (`#2a2522`): Hairline separators inside lists and tables.
- `--line` (`#342f2b`): Standard component and card borders.
- `--line-strong` (`#443e39`): Emphasized dividers and active outlines.
- `--line-field` (`#6f6760`): Form control boundaries.

### Brand & Semantic Accents
- `--spark` / `--accent` (`#ff8a50`): Brand spark and primary action accent (`--on-accent: #1f0d03`).
- `--accent-hover` (`#ffa070`), `--accent-soft`: Hover and tinted container states.
- `--ok` (`#5cc98f`): Verified, enabled, or passing state.
- `--warn` (`#e8b74a`): Caution, pending consent, or degraded state.
- `--danger` (`#ff7b6e`): Destructive action, quarantine, or error state (`--on-danger: #1f0d03`).
- `--focus`: High-visibility keyboard focus ring (`color-mix(in srgb, var(--accent) 80%, transparent)`).

## 3. Typography

A single UI font stack is used across the application (`--font-ui: "Instrument Sans", "Segoe UI", system-ui, "Twemoji", sans-serif`).

| Token | Size | Usage |
|---|---|---|
| `--fs-cap` | `12px` | Captions, table headers, timestamps, micro-labels |
| `--fs-ui` | `13px` | Buttons, navigation items, list rows, menus |
| `--fs-body` | `15px` | Message body, prose, text inputs (target 45–75 chars/line) |
| `--fs-h2` | `18px` | Section headings, empty/error state titles (`--fw-head: 600`) |
| `--fs-h1` | `26px` | Page headings (`--fw-head: 600`) |

## 4. Spacing (4px Base Grid)

All layout gaps, padding, and margins step on a 4px grid with an 8px primary rhythm:

- `--s-half`: `2px` (optical micro-adjustment only)
- `--s1`: `4px`
- `--s2`: `8px`
- `--s3`: `12px`
- `--s4`: `16px`
- `--s5`: `20px`
- `--s6`: `24px`
- `--s8`: `32px`
- `--s10`: `40px`
- `--s12`: `48px`

Frame dimensions: `--sidebar-w: 248px`, `--chat-col: 832px`, `--head-h: 52px`.

## 5. Radii & Elevation

- `--r-xs` (`6px`): Badges, chips, compact inputs.
- `--r-sm` (`10px`): Buttons, list rows, small cards.
- `--r-md` (`14px`): Panels, dialogs, composer containers.
- `--r-lg` (`20px`): Large feature surfaces and modals.
- `--r-pill` (`999px`): Pills, toggles, and rounded avatars.
- Elevation uses crisp `1px` borders combined with subtle directional shadows (`--shadow-pop`, `--shadow-composer`, `--shadow-drawer`, `--contact`).

## 6. Composition, Accessibility & Component Workflow

- **Responsive behavior:** Layouts must adapt cleanly at both desktop (`1280px`) and narrow (`390px`) widths without horizontal overflow.
- **Accessibility:** Use semantic HTML elements, explicit accessible names, full `keyboard` navigation, visible focus indicators, and `prefers-reduced-motion` support. Touch/click targets on mobile views must be at least `44px`.
- **Design Component tools:**
  - Read existing components with `dc_read` before replacing them with `dc_write`.
  - Retain `data-comment-anchor` attributes when revising reviewed elements.
  - Validate runtime rendering, overflow, and accessible names with `dc_check`, verify metrics with `dc_measure`, and mark the main entry component with `dc_set_entry`.
