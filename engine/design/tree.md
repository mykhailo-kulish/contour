# Model tree

Moved here from `contour-engine.yaml` → Interface "Meanings UI" → `binding`, word for word. The Design canvas shows the look; this note says what the picture cannot. The model keeps the rules any implementation must keep (see its `conventions`).

Every Contour System is a root node, expanded progressively (collapsed by default). Each
expandable row has two click targets: a chevron (› rotating 0°→90°) that toggles
expand/collapse, and the label that selects the element (opens its editor) and opens its
branch (never collapses — only the chevron collapses). Directly under an expanded System
sits a grouping selector — a two-tab row, 'By Actor' and 'By Component', scoped to that
System — that chooses how the System's Functions are nested: 'By Actor' (the default) nests
each Actor over the Functions it uses; 'By Component' nests each Component over the
Functions it performs. Both groupings are built from the one light System scope (an Actor's
uses and a Component's performs are both carried there), so switching tabs needs no further
fetch and does not change which element is selected. After the grouping branch come five
always-present group nodes (Data Objects, Events, Requirements, Guardrails, Bundles), each
showing a count, regardless of the active tab. The Bundles group lists the System's own
Bundles and the global ones it reaches, the global ones marked; its label opens the Bundle
Application view (Review Bundle Application) for the whole System, and a Bundle row opens
that Bundle's editor. Actor → the Functions it uses; Component → the Functions it performs;
Group node → its members. Leaves (Function, Data Object, Event, Requirement, Guardrail,
Bundle) have no chevron; clicking only selects. Every actionable row carries a status dot
(green complete / amber has gaps / red wrong); a System's dot is the worst of everything
under it. Each expanded branch ends with a '+ Add' row (in 'By Actor', '+ Function' adds a
Function to the open Actor; in 'By Component' the Component branch lists performed Functions
read-only, as allocation is edited on the Component); a legend and '+ New System' sit at the
foot. A filter box sits at the top of the tree, above the first System: typing narrows the
tree to the elements whose names contain the text (any case) and the branches leading to
them, opened while the filter is on; a clear button and Escape empty it, and a line under
the box says how many elements match, and that Systems not yet opened are matched by name
only. It is presentation over the scope already loaded and makes no engine call.
