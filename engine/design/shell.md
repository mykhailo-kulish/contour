# Shell and layout

Moved here from `contour-engine.yaml` → Interface "Meanings UI" → `binding`, word for word. The Design canvas shows the look; this note says what the picture cannot. The model keeps the rules any implementation must keep (see its `conventions`).

**View:** Business view

**Shell.** Three panes under a top bar. Top bar: Contour mark and product name, a breadcrumb trail
(System › Actor or Component, depending on the active grouping › element), a right-aligned
'Check model' button showing live contradictions/gaps counts, and a 'Business view' badge.
Left: Tree (280px). Center: Editor (flex, per kind). Right: Inspector (320px).

**Layout.** Three panes under a top bar: model tree (left, 280px), per-kind form editor (center, flex),
inspector (right, 320px).
