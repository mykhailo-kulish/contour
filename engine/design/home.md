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

## Implementation notes

System Home is the first tab of a System in the Console (`nodejs/src/ui/components/HomeView.jsx`);
the form is its "Details" tab (`?v=details`). It replaces the inspector while open. The Home read is
`nodejs/src/core/home.ts`. The elements a finding "affects" are the System's own elements the checker's
finding names; Complete is the elements none names; a half-open neighbour is one with no Components.
The top bar's counts come from the editor's own local checks and may differ from Home's, which are the
engine's Check Model — Check Model is the authority. Workspace (all Systems) is not built yet.
