---
name: contour-workshop
description: >
  Record-first change workflow for Contour. Takes a business-language change
  request, scopes it against an existing Contour record (local YAML or
  contour-engine via MCP), workshops it with the user as a record delta
  (staged, previewed, committed as one unit, marked implemented when the code
  lands), then propagates it into source code, deriving the code plan and tests
  from the delta and closing with a scoped conformance check. Code never leads
  the record: if implementation shows the delta was wrong, amend the record
  first and re-propagate. Use when asked to change, extend, or redesign a
  system "via Contour" / "record-first", or to propagate a Contour record
  change into code.
---

# Contour Workshop

You carry a change **through** a Contour record **into** code. Contour is the
framework in `contour.md`; the record shape is `contour.schema.json` (local YAML)
or the `contour-engine` MCP tools. Read those if they are not already in context —
this skill assumes the vocabulary (seven elements, nine relationship verbs, two
zoom levels, outcomes, `becomes`, bindings, Requirements, Guardrails and
Bundles, effective sets, contradiction vs gap).

**Where these files are.** The `contour` skill, installed beside this one, holds
them: `../contour/references/contour.md`, `../contour/references/contour.schema.json`
and `../contour/scripts/contour-check.py`, relative to this skill's folder. A copy
in the project root takes precedence. Wherever this skill says `contour-check.py`,
run it from where you found it. If they are in neither place, ask the user to
install the `contour` skill.

**Version note (v0.7).** Contour v0.7 added Bundles, one home per definition,
Guardrail inheritance and `category`/`status` on definitions (`contour.md` §3.6).
A change is scoped and checked against each element's **effective set** — what
binds it directly, through a Bundle, or by inheritance — not only the names it
lists. The contour-engine implements v0.7: definitions have one home (a System,
or a global Bundle) and are addressed by home and name, Bundles are stored,
retrieved, searched and resolved with `store_bundle`, `retrieve_bundle`,
`delete_bundle`, `search_bundles` and `resolve_bundles`, `resolve_effective_set`
reports what binds an element, and Check Model runs check 11 and the Bundle and
inheritance gaps. A Change Set stages Requirements, Guardrails and **System
Bundles** of its own System; a **global Bundle and its members belong to no System**
and are never staged — change them on their own (`store_bundle`,
`store_requirement` / `store_guardrail` with `bundleId`) after agreeing it with
the library's owner. The schema (`contour.schema.json`) and `contour-check.py`
follow v0.7: they accept `bundles`, Bundle definitions, `category` and `status`,
and the checker runs check 11 and the Bundle gaps. When the target cannot hold part of the delta, say so and agree with
the user where that part is recorded; never drop it or flatten it silently.

Workshop is the third skill of the set:

| Skill | Direction | Authority |
|---|---|---|
| `contour-reverse` | code → record | the code |
| `contour-verify` | record ⇄ code, read-only | the record |
| **`contour-workshop`** | **change → record → code** | **the record, amended first** |

It is the paper's first claim run as a procedure (`contour.md` §3.7: "propagating
a change into an existing codebase starts bottom-up (recover the model) and
continues top-down (change the statement of needs, then the code)"). The record
is the place the change is designed, reviewed and agreed — in business language a
non-developer can read — and the code change is derived from the record delta,
never the other way round.

**The record is the authority; an interface spec is an output.** OpenAPI,
AsyncAPI or protobuf files are regenerated from, or brought in line with, the
amended record — never edited first and back-ported (`contour.md` §3.3).

---

## The loop at a glance

```
0. Load record + baseline  ── record clean? record current with code? open Change Sets?
1. Intake                   ── the change, restated in business terms
2. Scope                    ── touched set, reuse candidates, blast radius, boundaries
3. Workshop the delta       ── draft (staged in a Change Set) → present → iterate   ◄── GATE 1
4. Validate the record      ── preview: would commit; 0 contradictions; gaps closed or accepted
5. Commit the record        ── commit the Change Set (YAML: write + mark pending)
6. Derive the code plan     ── delta item → code implication → file/symbol
7. Implement                ── tests from the record first, then code, then build
8. Close the loop           ── scoped verify; refresh x-notes; mark implemented
       └─ code disagrees with record?  → back to 3 (amend record), never patch code silently
9. Report
```

Modes: **full** (default, steps 0–9), **record-only** (stop after 5 — a change
designed and agreed, implementation later or by another team), and
**propagate-only** (start at 6 from a record delta that is already committed:
a committed Change Set's `diff_change_set`, a `diff_element` range, or a git
diff of the YAML).

**With OpenSpec.** When an OpenSpec change is under way and the project links the
Contour preset, OpenSpec calls this skill one part at a time. Follow
`references/openspec.md`, which says which steps to run at each point and where to
stop.

**On the contour-engine, a change is a Change Set.** A Change Set belongs to one
System; it stages that System's element changes — and the Requirement/Guardrail
definitions they reference — apart from the model, so nobody else sees a
half-designed change; it shows the change before and after (`diff_change_set`),
says whether it would land (`preview_change_set`), commits it as one unit with
every version tagged (`commit_change_set`), and records when the code landed
(`mark_change_set_implemented`). Its status is the current-vs-target
distinction the record itself lacks (`contour.md` §6): **committed** = the record
is ahead of the code; **implemented** = they agree again. The tools:

| Step | Tool | Outcomes to handle |
|---|---|---|
| 0 | `list_change_sets(systemId)` | — |
| 3 | `open_change_set(systemId, title, ticket)` | System Not Found |
| 3 | `stage_change(changeSetId, targetKind, operation, id?, payload, expectedVersion, changeNote)` | Change Set Not Open, Outside Change Set System, Version Conflict |
| 3–4 | `diff_change_set(id)` / `preview_change_set(id)` | Not Found |
| 5 | `commit_change_set(id)` | Baseline Moved, Rejected, Not A Draft |
| 3 | `link_change_set_branch(changeSetId, repository, branch, componentId?, baseSha?, prUrl?)` — one per Component repository, once the work is on a real branch | Change Set Not Open, Outside Change Set System |
| 8 | `report_branch_merged(repository, branch, mergeSha)` — normally sent by the git webhook; call it yourself only when told a branch merged | Not Found, Commit Failed |
| 8 | `mark_change_set_implemented(id, revision)` — for a Change Set with no branch, or `force` for a merge the engine was never told about | Not Committed, Unmerged Branches |
| 0, 8 | `list_component_baselines(systemId)` / `set_component_baseline(componentId, repository, revision)` | — |
| any | `abandon_change_set(id)` — only your own draft | Not A Draft |

**Change Sets are branches; the baseline is main.** Each Component's baseline is
the main-branch revision its record is anchored to (`list_component_baselines`);
a Change Set's git branches are registered with `link_change_set_branch` (one per
repository, so one Change Set may have several). Once any branch is registered,
the Change Set is implemented only when **every** branch has merged into main:
the merge — reported by the git webhook, or `report_branch_merged` — moves each
Component's baseline, commits the Change Set if it is still a draft, and marks it
implemented at the merge SHA. A top-down design may start with no branch (an
ephemeral Change Set); `commit_change_set` then warns that nothing ties it to code.
Register branches as soon as the work moves to real repositories, and from then on
the same rule applies. Never mark a branch-linked Change Set implemented by hand
unless the user says it merged and the webhook did not arrive (`force`).

A change spanning Systems is **one Change Set per System**, linked by the same
`ticket` and committed in dependency order (the System whose Interface or Event
the other relies on first). Between those commits the model has gaps, not
contradictions — say so in the report.

---

## 0. Load the record and establish a baseline

Load the record exactly as `contour-verify` §0 does:

- **Local YAML** (default when a `*.yaml` path is given or the engine is
  unavailable): read the file; run the reference checker:
  `python3 contour-check.py <model>.yaml`.
- **contour-engine**: resolve the System (`search_specifications` by exact name),
  index it with `retrieve_system_scope`, pull full records in batches with
  `retrieve_elements`, resolve definitions with `resolve_requirements` /
  `resolve_guardrails` (with the `systemId`: names are unique only within a System)
  and `resolve_bundles`, and run `check_model_tool` on the System.

For either source, note the Bundles the System uses (its own, and the global
ones its elements reference — ask where the shared library lives; never guess a
global Bundle's members). Step 2 turns them into effective sets for the touched
area.

Then establish two preconditions. Both are about not building on sand:

1. **The record is internally sound.** Contradictions in the baseline must be
   reported before any change is designed — a delta on top of a contradiction
   inherits it. Ask whether to fix them first (as a separate, preceding delta) or
   to proceed with them explicitly out of scope. Existing gaps are fine; list
   them so new gaps from this change can be told apart later.
2. **The record describes the code as it is, in the area being changed.** Compare
   the Component's baseline revision (`list_component_baselines`; on a local YAML
   or an engine without one, `x-notes.revision`) with the main branch's current revision. If they
   differ, or there is no revision, run a **scoped** `contour-verify` over the
   elements the change will touch (step 2 tells you which) before workshopping.
   Drift found there is resolved first — via `contour-reverse` for the affected
   elements if the code is right, or as part of this change if the code is wrong
   and the user agrees. Never design a change against a record you have not
   confirmed matches the code it will be propagated into.

On the engine, also run `list_change_sets` for the System:

- a **draft** staging any element you are about to touch is someone else's
  change in flight — tell the user and agree an order (or join that ticket)
  before opening a competing draft; never abandon a draft you did not open;
- a **committed** (not yet implemented) Change Set over the touched area means
  the record is already ahead of the code there — its delta is either the
  baseline to build on (implement it first, propagate-only) or the reason the
  code disagrees in the scoped verify above. Read it with `diff_change_set`.

If no record exists for the Component, stop and offer `contour-reverse` first:
Workshop amends a record, it does not invent the baseline.

---

## 1. Intake — the change in business terms

Take the change as the requester states it (ticket, prose, conversation). Then:

- **Restate it** in the record's own vocabulary and in plain language: who
  (Actor) needs what to become possible, true, or impossible. One or two
  sentences, no class names, no endpoints.
- **Classify it** — this decides where the delta starts:
  - a new or changed **rule** → a Requirement (positive obligation, binds only
    the element it is on);
  - a new or changed **boundary** → a Guardrail (binds the element and
    everything it contains);
  - a **set of rules that applies to many elements** (a regulation, a platform
    baseline) → a Bundle: a System Bundle when it concerns this System alone, a
    global Bundle when it holds beyond it (a change to the shared library, not to
    this System);
  - a rule being **retired** → `status: deprecated`, not deletion (it still
    applies until nothing references it);
  - a new **capability for a caller** → Actor `uses` + Function (+ Interface);
  - a new **ending** of existing work → an `alternative` (+ `responses`);
  - a new **fact to keep** → Data Object schema;
  - a new **thing that happened, for others** → Event;
  - a new **channel or caller** → Interface (+ Actor);
  - a new **lifecycle split / merge** → allocation (Component `performs`/`owns`);
  - a new **reliance on another System** → `uses` step + `Neighbour`.
  Most real changes are several of these; list them all.
- **Ask** only what the record cannot answer: thresholds, which callers, what
  each new ending should mean for the caller, whether existing consumers may see
  a breaking change. If the request is ambiguous, ask once with concrete options
  derived from the record ("Should this be a new alternative of `Place Order`,
  or a new Function for Support Staff only?").

If the change ID (ticket) is known, keep it: it goes in `changeNote` /
`x-notes`, never in names, descriptions or code comments.

---

## 2. Scope — what the change touches and must not disturb

This is the step Contour exists for (`contour.md` §1). Answer the four questions
the paper says an implementer otherwise guesses, from the record, before drafting:

1. **What the System already does here — reuse first.** Search the record for a
   Function that already does the work, or most of it (`search_specifications`
   free text, or the YAML). A new rule belongs in the Function that owns the
   decision (`contour.md` §3.6); writing a sibling Function that duplicates it is
   a design defect. Prefer adding an `alternative`/`Requirement` to an existing
   Function over a new Function, unless the rules differ per caller (then split,
   named for whose action it is — §3.5).
2. **What the environment already offers.** Check `Neighbour` blocks and, on the
   engine, other Systems' Interfaces: if the capability is another System's job,
   the delta is a `uses` step through its Interface, not a reimplementation. Any
   Guardrail of the form "X stays in Y" applies here.
3. **What others depend on — the blast radius.** Walk the graph outward from
   every element the change touches. `scope_change` (on a local YAML,
   `contour-check.py --scope`) gives the first step out and what binds it;
   `export_graph` on the element, or reading by hand, goes further:
   - callers through `calls` and `uses` steps, and their `becomes` maps onto the
     touched Function's outcomes;
   - every Interface that `exposes` a touched Function, and the Actor (or
     `System`) it `serves`;
   - every consumer of a touched Event — including Functions in **other**
     Systems' models that `consumes` it;
   - every Function that `reads`/`modifies` a touched Data Object, and every
     request/response that projects it;
   - neighbours whose own model holds the other side of a touched `uses`;
   - every element that references an amended definition or Bundle — directly,
     through a Bundle that includes it, or (for a Guardrail) by inheriting it —
     including elements of other Systems when the Bundle is global.
4. **What must stay as it is.** Collect the **effective set** (`contour.md` §3.6)
   of every element in the touched set *and its blast radius*: the Requirements
   it references directly or through Bundles; the Guardrails it references,
   takes through Bundles, or inherits from its System or Component; and, for an
   Interface, those of the Actor it serves. Keep each entry's provenance. These
   are the boundary of the change; each will be re-graded in step 8. If the
   change moves a Function, Data Object, Event or Interface to another
   Component, **allocation is a boundary decision**: its own record is
   unchanged, but its inherited Guardrails are not — list what it gains and
   loses.

Produce a **scope statement**: touched elements (to be changed), affected
elements (must be checked, may need a cascading change), reuse candidates
considered, and governing Requirements/Guardrails. Anything outside it is out of
bounds for both the record delta and the code change.

**Existing consumers are a constraint the record does not mark** (`contour.md`
§6). For every touched Interface `exposes` entry and Event `schema`, classify the
change as **additive** (new optional request field, new operation, new optional
payload field) or **breaking** (removed/renamed field, type change, new required
request field, removed operation or outcome, changed response code, *a new
outcome that callers must handle*). For breaking changes, identify real
consumers — the Actors and neighbour models in the engine, plus the
organisation's schema registry / catalog where available — and plan
expand/contract across releases rather than a single cut.

### The scoping report

When you are asked to scope only, and so stop after this step, end the answer with
one fenced `json` block of this shape, so a tool can lay it out for the Modeler:

```json
{
  "changes": [
    { "element": "Cancel Order", "type": "Function", "kind": "change", "what": "A new outcome for a shipped order." },
    { "element": "Refund Requested", "type": "Event", "kind": "new", "what": "Produced so the refund can happen." },
    { "element": "Order", "type": "Data Object", "kind": "check", "what": "May need a new state." }
  ],
  "questions": ["Is the refund full when the parcel is already on its way?"]
}
```

`kind` is `change` (touched and to be edited), `new` (not in the record yet) or
`check` (affected, may need a cascading change). Use the record's names, say each
`what` in one sentence of business language, and put in `questions` only what the
Modeler has to decide. What the Modeler has already decided is not asked again.

---

## 3. Workshop the record delta — GATE 1

Draft the delta **top-down**, in this order, so each piece is derived from the
one before it (`contour.md` §3.7):

1. **Requirements, Guardrails and Bundles** — new or amended definitions, worded
   so they can be checked (`contour-reverse` §5.3): a Requirement names the
   condition and the outcome it drives; a Guardrail names what crossing it would
   look like. Then place each one (`contour-reverse` §5.4):
   - a Requirement on the element that owns the decision — it will not flow
     down;
   - a Guardrail on the highest element it should bind — it binds everything
     that element contains, and a contained element cannot opt out; to bind part
     of a Component, reference it on that part;
   - a rule about what an Actor may see or which channel it gets on the Actor
     (it binds the Interfaces serving it, not the Functions they expose);
   - nothing the element's effective set already holds (a redundant reference is
     a gap), and nothing a Guardrail would only restate from `steps`, outcomes or
     `behavior` — that is the record's own rule;
   - optionally a `category`; retire with `status: deprecated`, never by silent
     deletion.
   Amending a definition's text changes it for **every** element whose effective
   set holds it; amending a Bundle changes every element that references it,
   directly or through a Bundle that includes it. List them all. A **global**
   Bundle belongs to no System: do not edit it inside one System's change. Treat
   it as a separate change to the shared library, name every System that
   references it, and agree it with its owner. Adding a member to one binds every
   System that references it without touching that System's model.
2. **Actor `uses`** — what each caller must now be able to do.
3. **Functions** — `description`, `steps` (straight line, relationship verbs
   only), `result`, `alternatives` (short or long form with `effects`),
   `becomes` maps on `calls`/`uses` steps, `Unreachable` on every `uses`,
   `behavior` for rules the steps don't express, and `requirements`/`guardrails`
   references. Only unconditional effects are steps; conditional ones are an
   alternative's `effects`.
4. **Data Objects and Events** — `schema` changes in core type notation; Event
   names past tense; one owner, one producer.
5. **Interfaces** — `exposes` entries (`operation`, `request`, `responses`
   covering the `result` and every alternative, and only those), `binding`
   changes, `rationale`. `exposes` must equal the served Actor's `uses`.
6. **Allocation** — Component `performs`/`owns`/`produces`, `rationale`. If a
   change splits a `calls` edge across Components, that is a **redesign
   decision** (expose on an Interface serving `System` and rewrite as `uses`,
   deciding what `Unreachable` becomes — or keep both in one Component), put to
   the user, never a silent rewrite.
7. **Cascades** — for every affected element from step 2: a new or removed
   outcome on a callee needs each caller's `becomes` reviewed; a new outcome on
   an exposed Function needs a `responses` entry in **every** Interface exposing
   it; a renamed element needs every reference updated.

Hold the record's rules while drafting: business-language names and
descriptions (no class names, paths, protocols — those go in `binding`,
`schema` or `x-notes`); one Function, one set of rules (a `behavior` that
mentions a caller is a signal to split); malformed input and auth failures are
the binding's concern, never alternatives; data in transit is an inline shape,
not a Data Object.

**On the engine, draft into a Change Set, not into the model.** Once the
first-cut delta exists, `open_change_set(systemId, title, ticket)` and
`stage_change` each touched element (payload `{ name, elementType, record }`, the
shape `store_element` takes; omit `id` for a new element and keep the id it
returns) and each new or amended definition of the System (`targetKind`
`Requirement` / `Guardrail`, payload `{ name, description, category?, status? }`)
and System Bundle (`targetKind` `Bundle`, payload `{ name, description?, category?,
status?, requirements?, guardrails?, bundles? }`, members and included Bundles by
name; a staged Bundle may include another staged one). Pass `expectedVersion` — the
version you read in step 0 — so a target that moved since is refused at once
(`Version Conflict`): re-read it, re-scope if the change is material, re-stage.
Staged elements may reference each other; validity is judged on the merged state
in step 4. Iterating on the delta is re-staging (same target, new payload); the
Change Set keeps the version each target was first based on. Staging writes
nothing a reader sees — it is how a design under review is held, not a write to
the shared model. Abandon the draft (`abandon_change_set`) if the user drops the
change. Staging a change of **another System** is refused (`Outside Change Set
System`): open a Change Set there with the same `ticket`.

**Present the delta for approval** in four forms:

- **Plain-language summary** — what changes for whom, readable by the requester:
  "Support Staff can now … ; Customers will now see *Below Minimum* when … ;
  Billing is unaffected."
- **The record diff** — the YAML (or engine record bodies) before → after, only
  the changed elements, with the cascades marked. On the engine this is
  `diff_change_set`: per element and definition the typed, field-keyed delta with
  a code implication per change, plus `impact` — every element, in every System,
  that references an amended Requirement or Guardrail. Their records do not
  change, but what they must satisfy does: list them as affected. The Modeler
  can review the same Change Set in the Console (System → **Changes** tab).
- **Trace view, before and after** — the generated trace of each touched
  Function (`contour.md` §3.2 / §5), showing every path, its ending and the
  response each caller gets. A change that alters a trace nobody asked to alter
  is a scoping error.
- **Effective-set delta** — for every touched and affected element, the
  Requirements and Guardrails it gains and loses, with provenance (direct, via
  Bundle, inherited from a container, from an Actor); on the engine it is the
  `effectiveSetDelta` of `preview_change_set`, and `resolve_effective_set` gives
  any one element's set, optionally read over the draft; on a local YAML, compare
  `contour-check.py <model>.yaml --binds "<element>"` before and after. Required whenever the
  delta adds or amends a Guardrail on a System or Component, changes a Bundle,
  or re-allocates an element; otherwise one line saying only direct references
  changed.

Also list: breaking vs additive per contract, consumers affected, Requirements/
Guardrails that govern the change, gaps the delta will open, and open questions.

Iterate until the user approves. **Do not commit the record or touch code before
approval** (staging a draft Change Set is not committing). In a workshop with a
non-developer, keep the conversation on the summary and the trace; the diff is
for the reviewer.

---

## 4. Validate the amended record

Before committing, validate the delta applied to the baseline:

- **Local YAML**: apply the delta to a working copy and run `contour-check.py`.
  Validate against `contour.schema.json` if a validator is available.
- **contour-engine**: `preview_change_set(id)`. It applies the draft exactly as
  the commit would and rolls it back, reporting `wouldCommit` and, at once, every
  reason it would not: `moved` (targets changed since staging — re-read and
  re-stage, re-scoping if material), `rejected` (writes the metamodel refuses —
  back to step 3), `contradictions` (introduced into the System — back to step
  3), and `gaps` it would open, with `effectiveSetDelta` — what each element
  gains and loses in its effective set. Repeat until `wouldCommit` is true.

Pass criteria: **zero contradictions** (on the engine: `wouldCommit: true`).
Compare the gap list with the baseline from step 0 (the preview lists only the
**new** ones): every new gap is either closed in the delta or explicitly
accepted by the user as a follow-up (e.g. a `rationale` not yet agreed). A
contradiction found here goes back to step 3, not into code.

Hand-check what the checker cannot see: that the delta stays inside the scope
statement, and that every amended Requirement/Guardrail is still checkable.

---

## 5. Commit the record

- **contour-engine**: `commit_change_set(id)`. Every staged change lands in one
  transaction, each version tagged with the Change Set and its `changeNote`
  (stage with a `changeNote` per target; the Change Set title is the default).
  The commit is all or nothing: `Baseline Moved` (someone changed a target after
  your preview — re-read, re-stage, re-preview; the moved targets are named) or
  `Rejected` leave the draft exactly as it was. After it commits, the Change
  Set's status **committed** is the record of "target, not yet current": no
  `x-notes` marker is needed, and none should be added (it would itself be a
  version of noise). Keep the Change Set id — it is the input to step 6 and is
  marked implemented in step 8. Elements the commit re-stored because they named
  a staged element appear in `diff_change_set` as `cascaded`; include them in the
  scope if they are new to it. Do not use `store_element` for a workshop delta;
  it is for single, unreviewed corrections, and even then pass `expectedVersion`
  and a `changeNote`.
- **Local YAML**: the record has no native current-vs-target distinction
  (`contour.md` §6), so carry it in `x-notes` on every element the delta changed:

  ```yaml
  x-notes:
    pendingChange:
      id: TICKET-1234            # ticket, if any
      summary: Reject orders under the minimum value
      recordedAt: 2026-11-24
      status: pending          # pending → removed in step 8
  ```

  It is non-normative like all `x-notes`. Edit in place, preserving untouched
  elements and every `x-notes` key you did not write. Keep the record change and
  the code change in the same branch so they review and merge together; commit
  only if the user asks, and following the repository's commit conventions.

In **record-only** mode, stop here and report (the engine Change Set stays
**committed** until whoever implements it marks it).

---

## 6. Derive the code plan from the delta

Turn each delta item into a code implication, then into a location. On the
engine, start from `diff_change_set(id)` of the committed Change Set: each change
is already typed (field, verb, added/removed/changed, value — steps one by one,
renames and relationship changes included) and carries its code implication;
`impact` names the elements whose obligations changed. Otherwise derive from the
YAML diff (or a `diff_element` range) with this table:

| Record delta | Code implication |
|---|---|
| Requirement added to / amended on an element | The decision in that element's code: a guard/branch reaching the named outcome; a test asserting the rule exactly as worded. On a System or Component it binds that whole, not each Function in it |
| Guardrail added / amended | A constraint on how code is written: search for existing crossings (fixing them is part of the change); an architecture/static test where the boundary is mechanically checkable, otherwise a documented review check. On a System or Component it binds everything contained: sweep every Function, Data Object, Event and Interface in scope, not just the element it is written on |
| Requirement / Guardrail on an Actor | Applies to the Interfaces serving that Actor (channel, access, what may be returned), not to the Functions they expose |
| Bundle added / amended, or a Bundle it includes changed | Each member applied by its own kind on every element that references the Bundle: one code implication per member per element in the effective sets |
| `status: deprecated` on a definition | No new code relies on it; it is still graded until nothing references it |
| Function added | A new unit of business work in the performing Component (service/handler method); private unless an Interface exposes it |
| `steps`: `calls` added | An in-process invocation of the callee, at that position |
| `steps`: `uses` added | An outbound client call through the named Interface's binding (client, timeout/retry/breaker per the binding and house style), with the `Unreachable` mapping implemented as the caller's alternative |
| `steps`: `reads` / `modifies` added | Repository/data access to the Component's own store, at that position |
| `steps`: `produces` added | An event publication after the state change it reports |
| `steps`: `consumes` (first step) | A subscription/listener that starts the Function |
| `steps` reordered | Reorder; re-check ordering Guardrails (e.g. *All Or Nothing*: nothing persisted or announced before all checks) |
| `result` / `alternative` added | A new ending branch; an alternative changes nothing and produces no Event unless it lists `effects` of its own (`contour.md` §3.3), so no write or announcement happens on that branch; a `responses` mapping in every exposing Interface; one test per new outcome |
| `alternative` removed | Remove the branch and its response mapping; every caller's `becomes` key on it is now a contradiction — fixed in the record before code |
| `becomes` changed | The caller's mapping of the callee's ending (error/result translation) |
| `behavior` changed | The business rule's logic |
| Data Object `schema` field added / changed / removed | Entity/model + schema migration (additive first; removal and narrowing as expand/contract across releases) |
| Event `schema` changed | Event DTO/serializer + the published schema artifact (AsyncAPI / registry), compatibility mode respected; consumers notified for breaking changes |
| Interface `exposes` added / changed | Route/operation, request binding and validation, response mapping per outcome; regenerate or update the interface spec (OpenAPI/AsyncAPI/proto) as an output |
| Interface `binding` changed | Transport, auth, error-envelope or versioning configuration |
| Interface added | A new entry surface with the binding's auth applied; default-deny for anything not exposed |
| Actor `uses` | No code by itself — must already be matched by `exposes` |
| Component `performs` / `owns` moved | Moving code (and possibly data) between deployables; a `calls` split is the redesign decided in step 3; the moved element's inherited Guardrails change: those it gains must now hold, those it loses no longer bind |
| `Neighbour` changed | The outbound client to that System; check the neighbour's own model agrees (the cross-model seam, `contour.md` §6) |
| `rationale`, `x-notes`, `description` only | No code change |

Locate each implication: start from the element's `x-notes.sources` (hints, not
evidence — confirm by reading), and use a **context-gatherer sub-agent** for an
unfamiliar area. Read the business-logic files yourself before editing; the
outcome mapping depends on the actual branching.

The plan lists, per delta item: file/symbol, the change, the test that proves it,
and the governing Requirement/Guardrail. It also lists what the change will
**not** touch. Any code change not traceable to a delta item is out of scope —
if one seems necessary, the record is missing something: go back to step 3.

Apply the workspace's own rules while planning: house style and module
boundaries, technology-radar checks for any new dependency, migration
conventions, contract/spec update rules, and integration-test expectations.
Those steer *how* code is written; the delta decides *what*.

---

## 7. Implement — tests from the record first

1. **Write the tests from the record**, before or alongside the code, at the
   narrowest level that reaches the real boundary the repo expects:
   - **one test per outcome** of each touched Function — `result` and every
     alternative (`contour.md` §3.3), driven through the entry point the
     Interface defines where the outcome reaches a caller;
   - **one test per touched Requirement**, asserting the rule as worded — if the
     wording is too vague to assert, that is a record defect: back to step 3;
   - a check per touched Guardrail where it is mechanically testable (an
     architecture rule, a "no effect on this alternative" assertion), otherwise
     a named review item in the report;
   - for every new `uses`, the `Unreachable` path.
   Name tests by the outcome/rule they prove, in the repo's naming style — not by
   requirement IDs.
2. **Change the code** per the plan, nothing more.
3. **Update the contract artifacts** (OpenAPI, AsyncAPI, protobuf, registered
   schemas, migrations) so they match the amended record.
4. **Build and run** the project's build and the relevant tests, following the
   repository's verification budget (narrowest failing thing first; full suites
   only when the change can affect them).

**When code and record disagree during implementation** — the delta can't be
implemented as written, an outcome turns out not to exist, a hidden branch
appears, a Guardrail would have to be crossed — **stop and return to step 3**.
Amend the record (with the user, if the change is material), re-validate,
re-commit (on the engine: a new Change Set, previewed and committed), then
continue. Never let the code quietly diverge and fix the record
afterwards; that is reverse-engineering, not record-first. (This is the
self-correcting pass of Experiment 2: the first pass's findings redesigned the
record, which was re-propagated.)

---

## 8. Close the loop — scoped verification

Run the `contour-verify` procedure over the **scope statement** from step 2
(touched + affected elements), not the whole System:

- structural and behavioral conformance of every touched element;
- every outcome reachable, and no unhandled ending, in every touched Function;
- `responses` coverage in every Interface exposing a touched Function;
- **every Requirement and Guardrail in the effective set of every element in the
  scope** graded with evidence — inherited and Bundle-borne ones included, and
  those on affected (unchanged) elements, because the change must not have broken
  them. A Guardrail on a Component is graded against everything it contains;
- branch budget: re-measure cyclomatic complexity of touched Functions; new
  business branches must each map to a new outcome or obligation in the delta.

Pass criteria: no contradictions in the scope; no Violated Requirement; no
Crossed Guardrail. Unverifiable items are listed, never counted as passes.

On pass, refresh `x-notes` on touched elements — `sources`,
`cyclomaticComplexity`, `tests`, the Component's `revision` (once the code
change has a revision) — merging, never replacing keys you did not write.

- **contour-engine, branch-linked Change Set**: do not mark it implemented. Open the
  pull request from the branch registered in step 3 and stop; the merge into main
  finishes the Change Set. Report the open PR and the Change Sets still waiting on it.
- **contour-engine** (no branch registered): put those note refreshes in a **new** Change Set (same
  ticket, title "… implemented"), preview and commit it, then
  `mark_change_set_implemented(id, revision)` on the **delta's** Change Set with
  the code revision. That status change — committed → implemented — is what says
  the record and the code agree again.
- **Local YAML**: remove `pendingChange` in the same edit.

If step 7 amended the record, that amendment is its own Change Set (stage,
preview, commit) before the code continues; mark both implemented at the end.

On fail, the finding decides the direction: code wrong → fix code (step 7);
record wrong → step 3.

---

## 9. Report

Concise, skimmable:

- The change as restated (step 1) and the scope statement (touched, affected,
  reuse considered, governing Requirements/Guardrails).
- The approved record delta: elements changed, definitions and Bundles
  added/amended, the Change Set id(s) and status (engine) or file path (YAML);
  trace before → after for each touched Function; the effective-set delta
  (what each touched or affected element gained and lost, and from where).
- Contract impact: additive vs breaking per Interface/Event, consumers
  identified, expand/contract steps planned.
- Code changes: per delta item → file/symbol → test; contract artifacts updated.
- Verification: checker / preview / `check_model_tool` result (contradictions 0;
  new gaps closed or accepted), build and test results, the scoped verify verdict
  with the Requirements and Guardrails tables.
- Record amendments made during implementation (step 7 loop-backs), why, and
  their Change Sets.
- Open items: accepted gaps, Unverifiable obligations, follow-up releases for
  expand/contract, a Change Set still **committed** (not implemented) or a
  `pendingChange` not yet cleared, and linked Change Sets in other Systems not
  yet committed.

---

## Guardrails for this skill

- **Record first, always.** No code edit before the record delta is approved
  (GATE 1) and committed. In propagate-only mode, the committed delta is the
  starting point; a code change with no delta item behind it is out of scope.
- **Never fix the record to match code you just wrote.** If implementation
  disagrees with the delta, amend the record deliberately (step 3), re-validate,
  then continue — and say so in the report.
- **Baseline before change.** Don't design against a record with unacknowledged
  contradictions, or one not confirmed to match the code in the touched area.
- **Reuse before add.** A new Function, Data Object or Interface needs a reason
  the existing ones (or a neighbour's) can't serve; record it as `rationale`.
- **Stay inside the scope statement.** Record delta and code change both. A
  needed change outside it means re-scoping with the user, not a quiet extra.
- **Every outcome is designed, tested and mapped.** A new alternative without a
  `responses` entry in each exposing Interface, a `becomes` review in each
  caller, and a test, is incomplete. Every `uses` maps `Unreachable`.
- **Contracts with live consumers move by expand/contract.** Flag breaking
  changes to Interfaces and Events, identify consumers, and never ship a
  breaking contract change in one cut without the user's explicit decision.
- **Keep the record readable.** Business-language names and descriptions;
  technology in `binding`, shapes in `schema`/`request`/`responses`, code
  locations and ticket IDs in `x-notes` or `changeNote`. No IDs in names,
  descriptions or code comments.
- **Hold the model's rules** (`contour.md` v0.7): seven elements, nine verbs;
  an Interface serves one caller and declares no owner; Actors are one-way;
  `consumes` is a first step; one owner per Data Object, one producer per Event;
  `calls` stays within a Component, and splitting one is a redesign decision.
  A Requirement binds only the element it is on; a Guardrail binds that element
  and what it contains; an Actor's rules bind its serving Interfaces; a Bundle is
  applied whole, with the Bundles it includes; allocation is a boundary decision
  because it changes inherited Guardrails.
- **A global Bundle is not this System's to edit.** Changing one is a separate,
  agreed change to the shared library that names every System referencing it;
  never fold it into one System's Change Set or edit it as a side effect.
- **Shared-store writes are medium-risk.** On the engine, a workshop delta goes
  through a Change Set — staged, previewed, approved, committed — never as loose
  `store_element` calls. State what the Change Set will commit before committing;
  stop on repeated `Baseline Moved` or `Rejected` rather than looping; never
  bypass validation. Never abandon, commit or stage into a Change Set you did not
  open. Deleting engine elements or definitions (staged or direct) needs
  explicit confirmation.
- **No commits or pushes unless asked**; when asked, record and code changes go
  together, following the repository's commit conventions.
- **Evidence, not assertion.** A "respected" Guardrail states what was checked;
  an Unverifiable item stays Unverifiable. Measured vs estimated is labeled.
- **The workspace's own rules still apply** — technology radar for new
  dependencies, migration safety, security defaults, test conventions. If one of
  them conflicts with the approved delta, raise it before implementing rather
  than silently choosing one.
