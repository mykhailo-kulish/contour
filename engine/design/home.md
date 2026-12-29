# Workspace and System Home

Moved here from `contour-engine.yaml` → Interface "Meanings UI" → `binding`, word for word. The Design canvas shows the look; this note says what the picture cannot. The model keeps the rules any implementation must keep (see its `conventions`).

Two landing screens above the editor, reached from the Contour mark and the breadcrumb.
Workspace (all Systems): a card per System — name, wrong / gaps / complete counts, its
active Change Set, and the Systems it depends on or is used by (a half-open neighbour is
marked) — beside one attention queue across Systems, ordered wrong before gap, and the
active Change Sets. System Home (one System, opened from a card or the System's tree row):
the verdict in a sentence; Wrong, Gaps, Complete and Unused Bundles counts; three starting
points (Start a Change Set, Model a new Function, Ask the assistant (opens the assistant panel)); and 'What needs
attention', a queue where each finding shows its kind, its severity chip, the checker's top-
down and bottom-up next steps, how many elements the fix touches, and a Fix button that
opens the element; beside it the active Change Set with Review, 'Code baseline' per
Component of this System only (revision and age, from the baseline the Component records),
'Connected Systems' (Systems it depends on or is used by, each with its health and a link to
its own home), and recent Change Sets with their status. Neither screen edits
anything.
