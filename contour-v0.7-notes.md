# Contour v0.7 — working notes: organizing Requirements and Guardrails

Status: working draft. The paper (`contour.md`) is bumped to v0.7 with these
changes in Sections 2, 3.3, 3.6, 3.7 and 6. The schema, the checker and the
engine follow v0.7; the skills' notes were updated to match.

## The problem

Requirements and Guardrails were defined once, in one flat namespace, and
referenced by name from each element. With many Systems that breaks down:

- names collide across teams, and the list to pick from is everything;
- nothing says whose a definition is, or which Systems an edit affects;
- a cross-cutting rule (a regulation, a baseline) has to be referenced from
  every element it applies to, one by one.

## What v0.7 adds

- **Bundles.** A named set of Requirements and Guardrails, referenced as one
  through a `bundles` list on any element. Record-tier, like its members: no
  new element, no new relation. Applied whole, together with any Bundles it
  includes.
- **Bundles include Bundles.** A Bundle may list other Bundles in its own
  `bundles`. Rules shared by related Bundles live once, in a small Bundle they
  include (`Clean Core` in both Domain-Driven Design and Hexagonal
  Architecture). No cycles. A rule reached by several paths is one entry in the
  effective set, with every path as provenance, and is always named by the
  Bundle it lives in.
- **One home per definition.**
  - Requirements and Guardrails live in a **System**. A **System Bundle** groups
    that System's own definitions and may include its other Bundles and any
    global Bundle.
  - Shared rules live only as members of a **global Bundle**, reached only
    through that Bundle or one that includes it. A single shared rule is a
    Bundle of one. A global Bundle includes only global Bundles.
  - A global Bundle applies only where an element references it; publishing it
    applies it nowhere.
  - Global members are reported as `Bundle › Name`, so a System's own
    definition may share a short name.
- **How they apply.**
  - A Requirement binds the element it is referenced from, and only that element.
  - A Guardrail binds that element and everything it contains: System → its
    elements; Component → what it performs, owns, produces, and the Interfaces
    on it. `calls`, `uses`, `exposes`, `consumes` are not containment.
  - A Requirement or Guardrail on an Actor binds every Interface that serves
    that Actor, and goes no further (an Interface does not contain the
    Functions it exposes).
  - A Bundle expands where referenced, with every Bundle it includes; each
    member then applies by its kind.
  - What binds an element is its **effective set**, each entry with provenance
    (direct, via a Bundle, inherited from a container).
  - Moving a Function between Components changes its inherited Guardrails:
    allocation is a boundary decision.
- **`category`.** Optional, shared by both kinds, from a recommended list:
  Business, Responsibility, Data, Consistency, Compatibility, Performance,
  Operability, Compliance. Not checked.
- **`status: deprecated`.** Still applies; reported as a gap wherever it is in
  an effective set.
- **Records and Guardrails don't overlap.** What a Function does and how it
  ends is functional and lives in its steps and outcomes; a Guardrail is a
  boundary on how it may be built. `All Or Nothing` is trimmed to its
  boundary ("nothing is persisted or announced until every check has
  passed"); that an alternative changes nothing is the record's own rule
  (Section 3.3).
- **Checker.** New contradiction (consistency check 11: references resolve
  within reach). New gaps: deprecated definition in effect; redundant reference
  (already inherited or already via a Bundle).

## Why Bundles nest

Writing sample Bundles for DDD and Hexagonal Architecture put the same two
rules into both (core has no infrastructure; adapters make no business
decisions). With one home per rule and no nesting, the only choices were to
write each rule twice and let the texts drift, or to factor them into a third
Bundle that every System has to remember to attach next to either style.

Two fixes were weighed:

- **A global library of rules that Bundles reference.** Removes duplicates, but
  gives shared rules a second kind of home, and v0.7 had dropped it for that.
- **Bundles including Bundles** (adopted). Every rule keeps one home; shared
  rules are factored into a small Bundle that each style includes, so each
  style stays complete on its own. It also gives composition — a company
  baseline as one Bundle of Bundles. The cost is cycles to forbid and paths to
  show in provenance.

## Why Requirements don't flow down and Guardrails do

They fail differently (Section 3.6). A Guardrail is a boundary: if the contents
of a Component could cross it, it would bound nothing. A Requirement is an
obligation on the element that owns the decision — the reason `Minimum Order
Value` is on `Place Order`, not `Calculate Total`. Copying obligations downward
would blur that placement.

## Considered and dropped

| Idea | Why dropped |
| --- | --- |
| `kind` field on definitions | Repeats the type |
| `applies_to` element types | Contradicts "referenced from any element" |
| `scope` + `owner_id` on every definition | Usage is derivable; only the home is not, and one home field covers it |
| Global Requirements/Guardrails outside Bundles | Two ways to share a rule; a Bundle of one is enough |
| Separate category lists per kind | Mostly duplicates; one list keeps filters and Bundles coherent |
| `rationale` / `driver` / `implication` on definitions | Documentation, not grounding; the element `rationale` already exists |
| `check` (structural / asserted / graded) | Deferred: needs a predicate vocabulary of its own |
| `required` Bundles with exemptions | Left open (Section 6) |
| Removing part of a Bundle on one element | Makes Bundles dishonest; split the Bundle instead |
| Global rules in a library, referenced by Bundles | A second kind of home for shared rules; nested Bundles remove duplicates while keeping one home |
| `tags`, search, storage, picker | Engine concerns, not the model's meaning |

## Still to do

1. `contour.schema.json`: `Bundle` (global and System), `bundles` on elements and Bundles,
   `category`, `status`; how a System's model refers to the global library.
2. `skills/contour-check.py`: resolve Bundles and the Bundles they include
   (rejecting cycles), compute effective sets with
   inheritance, check 11, the new gaps.
3. `skills/*/contour-reverse`, `contour-verify`: know Bundles and inheritance
   when recovering and verifying.
4. `example/`: one model using a global and a System Bundle.
5. Engine: homes, Bundle tables, effective set, delta on re-allocation — done in
   `engine/nodejs` (see `engine/README.md`). The Console's Bundle
   editor and pickers are done too. Still open: id-based links (elements still reference
   definitions by name).
