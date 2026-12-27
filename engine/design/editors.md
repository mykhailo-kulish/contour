# Per-kind editors

Moved here from `contour-engine.yaml` → Interface "Meanings UI" → `binding`, word for word. The Design canvas shows the look; this note says what the picture cannot. The model keeps the rules any implementation must keep (see its `conventions`).

## Actor

A Uses list of the Functions the Actor uses (each a row with a status dot, opening that
Function), plus '+ New Function for this Actor'.

## System

Four count cards: Actors, Functions, Data Objects, Events.

## Function

Steps (ordered main path: one verb consumes/calls/uses/reads/modifies/produces + one target;
verb dropdown shows the bare verb, the target dropdown is scoped to what that verb may reach
— calls to a same-Component Function, uses to Interface/Function grouped by System own-
first, reads/modifies to a Data Object of this Component, produces to an Event of this
Component, and consumes to an Event grouped by System: every Event in the model, labelled
with its owning Component and grouped under its System, with this System's own Events listed
first — because a consumes step subscribes to an Event another Component produces, usually
in another System, so the dropdown is never scoped to the own System). The uses and consumes
target pickers are type-in searchable comboboxes (see conventions: Searchable picker)
because their option lists span every System and can grow long; the shorter
calls/reads/modifies/produces pickers are plain selects. Outcome mapping (becomes): resolves
the actual target Function and offers its real outcomes (result + alternatives), plus
Unreachable for uses; each maps to one of this Function's own outcomes, unmapped continues
the main path. Outcomes: the main result (green) and named alternatives (amber) with a
plain-language when and optional effects. Business rules: behavior prose. Data it touches:
chips derived from reads/modifies. Exposed by: a read-only panel listing the Interfaces that
expose this Function (derived from each Interface's exposes), each row showing the Interface
name, who it serves and its binding style, and opening that Interface when clicked; a
Function no Interface exposes reads as private. A Form/Diagram toggle switches the editor
body to a read-only Diagram View of the element's graph (see conventions).

## Component

The Component's description, the Functions it performs, the Data Objects it owns, the Events
it produces, and its rationale/requirements/guardrails.

## Interface

The channel's serves (the one caller it is for — an Actor of this System, or the reserved
word System for this System's own Components — chosen from the System's Actors plus System),
its binding (a style dropdown — OpenAPI / gRPC / MCP / AsyncAPI / Web UI — and the free-form
binding keys that style interprets, edited as key/value rows), and its exposes: the
Functions it makes reachable, each a block with the Function name (chosen from the System's
Functions), an operation string, a request shape and a per-outcome responses map. The
request is edited with the same universal shape editor Data Objects and Events use (see
conventions: Shape editor), scoped so a reference may only name a Data Object the
Interface's own Component owns (contour.md §3.3 check 4). Each response is a code plus an
optional body; the body is edited with that same shape editor. The exposes editor offers the
target Function's real outcomes (result + alternatives) as the response rows to fill in, so
responses stay aligned with the Function. Because an Interface sits on whichever Component
performs what it exposes, the Component is shown read-only (derived), never chosen here. A
Form/Diagram toggle switches the editor body to a read-only Diagram View of the element's
graph.

## DataObject/Event

The universal shape editor (see conventions: Shape editor) in Contour core type notation, or
a link to an external spec (AsyncAPI/JSON Schema/Avro). A Data Object may also define named
nested types; an Event edits a single payload shape. Nested/embedded objects render as their
own separate block — the root shape first, then every named nested type (Owner.Type) and
every anonymous inline { … } shape as its own labelled block — the same decomposition
editing and viewing.

## Requirement/Guardrail

Name + description definition editors (defined once, referenced by name from any element).

## Bundle

Name, description, scope (System or global), the Requirements and Guardrails it holds and
the Bundles it includes. Beside the Form a read-only 'Applied to' tab opens the Bundle
Application view (see Review Bundle Application): the elements and Components the Bundle
binds, each with its path. The System's 'Bundles' tree group opens the same view for the
whole System, By Bundle or By Component.
