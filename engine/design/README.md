# Meanings design

The Design canvas is the **single visual source of truth** for the Meanings UI
(the Console). `contour-engine.yaml` → Interface "Meanings UI" →
`binding.designSystem.source` points here; the yaml carries behaviour only.

`canvas/` — one editable `.dc.html` artboard per screen, plus `canvas.json`
(artboard positions):

- `Main.dc.html` — the design-system sheet: colour tokens, type, controls,
  chips, the searchable picker. Colours are CSS variables (`--c-*`) in each
  file's `:root`.
- `Function`, `Actor`, `System`, `Interface`, `DataObject`, `Requirement`,
  `Workspace`, `Home`, `Bundle`, `BundleApplication`, `BundleByBundle`, `Diagram`, `History`, `Changes`, `ChangeSet` — the screens, linked
  to one another so they click through.

Edit it visually in the Claude canvas "Meanings UI design", then copy its
`project/` files back into `canvas/`. Carry any change into
`nodejs/src/ui/theme.js` and `styles.css`.
