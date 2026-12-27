# Interaction conventions

Moved here from `contour-engine.yaml` → Interface "Meanings UI" → `binding`, word for word. The Design canvas shows the look; this note says what the picture cannot. The model keeps the rules any implementation must keep (see its `conventions`).

Tree navigation with two click targets per expandable row (chevron toggles, label
selects+opens). Under each System a two-tab grouping selector ('By Actor' / 'By Component')
chooses how Functions are nested; the choice is per System and persists while the System
stays open; it re-nests the same light-scope data and makes no further engine call. Inline-
editable name, kind-specific description, and (for non-definitions) a Requirements +
Guardrails panel; a Save bar at the foot writes through to the core. Status per element:
green complete, amber has gaps, red contradicts; gaps never block a save (incomplete is not
invalid). The inspector shows WRONG: CONTRADICTS THE MODEL (red), STILL TO FILL IN (amber
gaps), and a references panel (USED BY / APPLIES TO / USED BY FUNCTIONS). The top bar's
Check model is the core's authoritative verdict, shown next to the editor's instant local
hints. Confirm-before-remove. Names resolve within the System; a step or attachment refers
to another element by name, never by id — except a consumes step, whose target Event may
belong to another System, so it is resolved by Event name across the whole model
(disambiguated by its owning Component/System in the picker). Searchable picker: a target
dropdown that can grow long — a Steps editor's uses target (every Interface/Function across
Systems) and its consumes target (every Event across Systems) — is a type-in searchable
combobox, not a plain select. It shows the current value, opens a filter box on focus/click,
and narrows the options as the Modeler types (case-insensitive substring match over the
option label, including the owning Component/System text), while preserving the System
grouping (an optgroup is shown only while it still has a match, with its System heading).
Keyboard works throughout: type to filter, arrow keys to move through visible options, Enter
to pick, Escape to close without changing; the control is reachable and labelled for
assistive tech. Choosing an option stores the bare name (for
consumes/produces/reads/modifies/calls) or the 'Interface / Function' string (for uses),
exactly as the plain select did — the search is presentation only and changes no stored
value, no scoping rule, and makes no further engine call. A short list still behaves
sensibly (the filter box simply matches everything). Shareable View URL: the Console keeps
the browser's address bar in step with the current view so a Modeler can copy the URL and
share it. The path carries the selected System and element by id (so it survives renames),
and query parameters carry the per-System Function grouping (By Actor / By Component) and
whether the center pane shows the Form or the Diagram. Selecting an element, switching
grouping, or toggling Form/Diagram replaces the URL in place (history.replaceState) without
a reload; a cross-view jump a Modeler would expect Back to undo pushes a history entry, so
the browser Back/Forward buttons walk the visited views. On load, and on popstate
(Back/Forward), the Console reads the URL and restores that view: it selects the element,
reveals its branch in the tree, and applies the grouping and pane. An id that no longer
resolves falls back to the nearest valid view — the System if only the element is gone, or
the model root if neither resolves — never an error. Shape editor: one universal editor
edits every structured shape in the model — a Data Object's fields, an Event's payload, and
an Interface's request and each response body. A shape is a set of fields; each field has a
name, a kind (basic type, enum, Data Object reference, nested type, projection, inline
shape, or type-notation as written), an optional list suffix ([] / [1..]) and an optional
flag (?), with a live 'As written in Contour' preview and every nested/inline shape lifted
into its own labelled block. The shape is stored structurally, not as an opaque string: a
field maps to its type-notation string, and an inline { … } shape is extracted into a real
nested object rather than kept as a string — so a request stored as { id: uuid } is the
object { id: "uuid" }, and a response body { code: 200, body: "Order { id, status }" } keeps
body as a shape. When a shape is used inside an Interface (a request or a response body),
reference options are scoped to the Data Objects the Interface's own Component owns
(contour.md §3.3 check 4); Data Object and Event schemas may reference any Data Object and
may define named nested types, and may instead link to an external spec. The Function
editor's Exposed by panel and the Interface editor's exposes list are two views of the same
exposes relationship: editing an Interface's exposes is authoritative, and a Function's
Exposed by panel is derived read-only from it, so the two never disagree. An Interface's
serves names exactly one caller and must resolve to an existing Actor of the System or the
reserved word System; the Component an Interface sits on is derived from what it exposes,
never chosen. A Data Object's or Event's schema, and an Interface's request and response
bodies, are rendered as separate blocks (root first, then each nested/inline shape as its
own block) — the same decomposition when editing and when viewing. For non-definition
elements a Form/Diagram toggle switches the center pane to a read-only Diagram View of the
element's graph. The Diagram View has zoom, fit and full-screen controls: zoom in, zoom out,
reset to 100%, fit-to-view (scale and centre the whole diagram), and expand to full screen
(and back); the Modeler can also drag to pan when the diagram overflows its frame. Wheel
zoom is smooth and eased — proportional to the scroll amount, not a fixed jump — and keeps
the point under the pointer fixed. Dragging to pan never selects the diagram's label text
(text selection is suppressed on the diagram surface, and any selection a drag starts is
cleared), so panning stays clean. The view opens with nothing highlighted; selecting a node
highlights that node and its downstream path — following the relationships in their
direction, in full depth (the transitive closure of outgoing edges), each reached node and
the edge reaching it at full strength, nothing dimmed. Upstream nodes that point at the
selected one are not highlighted. A single click (press and release without dragging) is
what selects a node or, on empty canvas, clears the selection; clicking the selected node
again also clears it. Zoom, pan, full screen and highlight are presentation over the graph
the engine already returned — they re-derive no structure and make no further engine call.
For a stored element (not a Requirement/Guardrail definition) a third tab beside Form and
Diagram, History, is View Element History: it lists the element's versions newest first —
version number, when, who wrote it and its change note, with a removed element's final
version marked as the removal — and compares two of them, by default the latest with the one
before, the Modeler picking any other pair. Each change is shown by what it touched (a
record field, a renamed name, a moved System, an added or removed relationship, a single
step), whether it was added, removed or changed, its value and what it means for the code. A
version written by a committed Change Set is labelled with it — 'via Change Set' and the
Change Set's title — and the label links to the System's Changes tab with that Change Set
open (shareable as ?v=changes&cs=<id>), so the version is read as part of the whole change
it belonged to. The tab is shareable like the others (?v=history) and read-only: it makes no
write and offers no restore. On a System, a further tab, Changes, is Review Change Set: it
lists the System's Change Sets newest first — title, ticket, status, who opened it and, for
a draft, what it stages — and opening one shows it before and after: each touched element
and definition with what changed, its value and what it means for the code, any element
healed by a commit marked as cascaded, the elements in every System that reference a changed
definition, and for a draft whether it would commit — the contradictions it would introduce
and the gaps it would open. Shareable as ?v=changes. Read-only: the Console neither stages,
commits nor abandons; those go through the Contour MCP Server. In the Diagram View, history
mode is chosen from a Change Set selector above the diagram ('History: off' by default); it
is shareable as ?v=diagram&cs=<id>. Marks use the existing tokens — green (added), red
(removed), amber (changed) as node outline and edge colour — plus a '+ ', '− ' or '~ ' label
prefix, dashed lines for removed relationships and a legend strip under the diagram that
never covers a node, so nothing relies on colour alone. Selection highlight, zoom, pan and
full screen work the same in history mode. Save is a split button: Save (the default) writes
directly to the current baseline — or, while a Change Set is active, stages into it; its
menu offers Start a new Change Set…, which asks for a title, an optional ticket and the
Modeler's name (remembered in the browser) and makes the new Change Set active. A projection
selector in the top bar ('Viewing: Baseline ▾') lists the System's open drafts and committed
Change Sets; selecting an open draft makes it active (anyone may work in any open draft
until proper authentication exists), selecting a committed one shows a read-only projection
over the current baseline. The tree, editor, inspector, Check model and Diagram all read
through the selection — the tree and editor show the draft's staged records at once, the
inspector's 'used by' and other derived relationships stay the baseline's until commit (said
in the banner), and Check model on a draft runs the full preview; tree rows carry the +, −
and ~ marks in green, red and amber, and a removed element stays where it was in the tree,
struck through and marked −; the editor shows the open Change Set's own mark on the element
and, for a committed projection, a read-only note. An active draft shows a banner under the
top bar with its title, how many changes it stages, Commit and Revert; Revert asks for
confirmation and then deletes the draft. The selection is shareable as ?cs=<id> on any view;
the Diagram's History selector and the Changes tab select the same Change Set.
