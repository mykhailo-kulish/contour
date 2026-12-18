# Meanings design

The visual source of truth for the Meanings UI (the Console). Referenced from
`contour-engine.yaml` → Interface "Meanings UI" → `binding.designReference`.

- `meanings-design.html` — one self-contained page: tokens, parts and every
  screen, switched by a tab strip. Open it in a browser.
- `canvas/` — the same screens as an editable Design canvas: one `.dc.html`
  artboard per screen (click-through links between them) plus `canvas.json`
  (artboard positions). Styles are inlined per element and share the `--c-*`
  tokens from each file's `:root`. Synced from the Claude canvas
  "Meanings UI design" on 2026-12-18; to edit it visually, open that canvas,
  then copy its `project/` files back here.

Changing the look: edit it in the canvas (or the HTML page), then carry the
change into this folder, the yaml's `designSystem` text and
`nodejs/src/ui/theme.js`.
