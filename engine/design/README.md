# Meanings design

This folder is the **single source of truth for how the Meanings UI (the Console)
looks and flows**. `contour-engine.yaml` → Interface "Meanings UI" →
`binding.design` points here. The model keeps the high-level specification — the
Functions the screens call, what each ending means, and the rules any
implementation must keep (`binding.conventions`). It does not restate layout,
navigation, labels or visuals.

**If they disagree:** about how something looks or flows, `design/` wins; about
what a Function does, the model wins.

## Contents

`canvas/` — one editable `.dc.html` artboard per screen, plus `canvas.json`
(artboard positions):

- `Main.dc.html` — the design-system sheet: colour tokens, type, controls,
  chips, the searchable picker. Colours are CSS variables (`--c-*`) in each
  file's `:root`.
- `Workspace`, `Home`, `AssistantCopy`, `AssistantAnswer`, `AssistantSession`, `Function`, `Actor`, `System`, `Interface`, `DataObject`,
  `Requirement`, `Bundle`, `BundleApplication`, `BundleByBundle`, `Diagram`,
  `History`, `Changes`, `ChangeSet` — the screens, linked to one another so they
  click through.

Notes for what a picture cannot say (moved word for word out of the model):

- `shell.md` — top bar, three panes, widths
- `tree.md` — the model tree: rows, groupings, groups, filter
- `editors.md` — the body of each per-kind editor
- `home.md` — Workspace and System Home
- `assistant.md` — the read-only assistant panel and the engine's provider options
- `conventions.md` — interaction detail: pickers, shape editor, Diagram, History,
  Changes, Change Set projection

## Screens and the Functions they call

| Screen | Functions (model) |
|---|---|
| Workspace | View Workspace |
| Home | View System Home |
| Assistant session (no provider / with provider) | Ask The Assistant (calls Read Assistant Settings, Suggest Assistant Scope, Run Assistant Skill) |
| Tree | Open Model, Explore Models, Filter Model Tree |
| Element editors | Read Element, Save Element, Define Requirement or Guardrail |
| Bundle application (By Bundle / By Component) | Review Bundle Application |
| Diagram, History | Read Element, View Element History |
| Changes, Change Set | Review Change Set, Start / Commit / Revert Change Set In View |
| Top bar | Check Model in View |

## Working with it

Edit it visually in the Claude canvas "Meanings UI design", then copy its
`project/` files back into `canvas/`. Carry any change into
`../nodejs/src/ui/theme.js` and `styles.css`.
