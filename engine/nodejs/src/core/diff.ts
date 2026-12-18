// Typed, field-keyed delta between two revisions of one element's record body.
//
// Diff Element returns this instead of a line-by-line text diff: each change names the record
// field or relationship verb it touches, whether it was added, removed or changed, and the value,
// plus an `implication` derived from the same Contour invariants Validate Element and Check Model
// enforce — so the delta reads as a change agent's task list (Requirements: Delta Is Typed And
// Field Keyed, Delta States Code Implications). Which fields can change depends on the element's
// type, since a System is itself an element with its own record (contour.md 3.3).

export type ChangeKind = "added" | "removed" | "changed";

export interface Change {
  field: string;
  verb?: string; // the relationship verb this field is stored as, when it is a reference list
  kind: ChangeKind;
  name?: string; // for a keyed collection (an alternative, an exposed Function), the entry's key
  value?: unknown; // the "to" value (added/changed) or the "from" value (removed)
  implication: string;
}

// The reference-list fields of each element type and the verb each is stored as — mirrors
// LIST_REFERENCE_FIELDS in contour.ts, but kept local so the diff names the verb in its output.
const LIST_FIELD_VERB: Record<string, string> = {
  groups: "groups", performs: "performs", owns: "owns", produces: "produces",
  exposes: "exposes", uses: "uses", requirements: "", guardrails: "",
};

// Fields whose value is a keyed object (name -> detail), diffed per key. `x-notes` is the
// non-normative developer/LLM notebook any element may carry; diffing it per key names the exact
// note that moved (a `sources` location, a `cyclomaticComplexity` measurement, a `finding`).
const KEYED_FIELDS = new Set(["alternatives", "exposes", "x-notes"]);

// A stable, order-insensitive view of a list of scalars.
function asSet(v: unknown): Set<string> {
  if (!Array.isArray(v)) return new Set();
  return new Set(v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))));
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// The implication of a change, keyed by field (and kind). Derived from the Contour invariants:
// an added alternative needs a response mapping in every exposing Interface and a test; a changed
// performs may split a calls edge across Components; a System gaining a groups entry is a new
// Component to allocate; an added requirement/guardrail reference becomes an obligation to grade.
function implicationFor(elementType: string, field: string, kind: ChangeKind, name?: string): string {
  const who = name ? `'${name}'` : "an entry";
  // `x-*` fields (x-notes first among them) are extensions: non-normative, outside every Contour
  // check, so a change to them never alters the model's meaning or an obligation to grade.
  if (field.startsWith("x-")) {
    const what = field === "x-notes" && name ? `Note '${name}'` : `Extension '${field}'`;
    const base = `${what} ${kind} — informational only: it creates no edge, runs in no consistency check and changes no Requirement/Guardrail verdict.`;
    if (field === "x-notes" && (name === "sources" || name === "repository" || name === "revision"))
      return `${base} Code locations moved — re-confirm the element still resolves where the note says before relying on it.`;
    if (field === "x-notes" && name === "cyclomaticComplexity")
      return `${base} A changed complexity figure is the earlier measurement, not evidence — re-measure if the branch budget matters.`;
    return base;
  }
  switch (field) {
    case "steps":
      return "The Function's main path changed — re-trace outcomes, becomes mappings and the one-test-per-outcome coverage.";
    case "result":
      return "The main-path ending changed — update every Interface response map that names it and its test.";
    case "alternatives":
      if (kind === "added")
        return `New outcome ${who} — add a response mapping in every Interface exposing this Function, and one test for it (contour.md 3.3 check 2).`;
      if (kind === "removed")
        return `Outcome ${who} removed — drop its response mapping from every exposing Interface and its test; check no caller's becomes still maps to it.`;
      return `Outcome ${who} changed — re-check its response mapping and test.`;
    case "exposes":
      if (kind === "added")
        return `Interface now exposes ${who} — the Actor it serves must 'use' it, and its responses must cover exactly that Function's outcomes (checks 1, 2).`;
      if (kind === "removed")
        return `Interface no longer exposes ${who} — a caller 'uses' step or the served Actor's 'uses' may now be a gap.`;
      return `Exposed Function ${who} changed — re-check request/response shapes against its outcomes.`;
    case "performs":
      return "Function allocation changed — a 'calls' step that now spans two Components contradicts the edge; it is a redesign (one Component, or an Interface + 'uses'), never a silent rewrite (check 9).";
    case "owns":
      return "Data Object ownership changed — reads/modifies must stay with the owner; a cross-Component reader must go through an Event or external Function (principle 4, check 10).";
    case "produces":
      return "Event production changed — an Event is produced where its Function runs; check its consumers in other Systems still resolve.";
    case "groups":
      return kind === "added"
        ? `System grouped a new Component ${who} — allocate its Functions, Data Objects and Events, and give it a rationale.`
        : `Component ${who} left the System — its allocations and Interfaces may now be gaps.`;
    case "uses":
      return "An Actor's used Functions changed — every Interface serving it must expose exactly this set (contour.md 3.7).";
    case "serves":
      return "The Interface's caller changed — what it exposes must now equal that caller's 'uses' (check 1, 3.7).";
    case "binding":
      return "The Interface binding changed — regenerate or re-check its spec (OpenAPI/gRPC/…) against the record.";
    case "schema":
      return "The shape changed — update every request/response projection that references it and any bound consumer.";
    case "requirements":
      return kind === "added"
        ? `New obligation ${who} — satisfy it and grade the element against the Requirement's description (3.6).`
        : `Requirement ${who} no longer referenced — its test no longer applies to this element.`;
    case "guardrails":
      return kind === "added"
        ? `New boundary ${who} — the implementation must stay inside it; grade against the Guardrail's description (3.6).`
        : `Guardrail ${who} no longer referenced — its boundary no longer governs this element.`;
    case "description":
    case "behavior":
      return "Prose changed — re-read; may change how a reader or agent interprets the element without any structural signal.";
    default:
      return `Field '${field}' ${kind}.`;
  }
}

// Compute the delta from `fromBody` to `toBody` for an element of `elementType`.
export function diffBodies(
  elementType: string,
  fromBody: Record<string, unknown>,
  toBody: Record<string, unknown>,
): Change[] {
  const changes: Change[] = [];
  const fields = new Set<string>([...Object.keys(fromBody ?? {}), ...Object.keys(toBody ?? {})]);

  for (const field of fields) {
    const a = (fromBody ?? {})[field];
    const b = (toBody ?? {})[field];
    if (deepEqual(a, b)) continue;

    const verb = LIST_FIELD_VERB[field];
    const base = (kind: ChangeKind, name?: string, value?: unknown): Change => ({
      field, ...(verb ? { verb } : {}), kind, ...(name ? { name } : {}),
      ...(value !== undefined ? { value } : {}), implication: implicationFor(elementType, field, kind, name),
    });

    // A keyed collection (alternatives, exposes): diff per entry so each outcome/operation is
    // its own change with its own implication.
    if (KEYED_FIELDS.has(field) && (isObj(a) || isObj(b))) {
      const ao = isObj(a) ? a : {};
      const bo = isObj(b) ? b : {};
      const keys = new Set<string>([...Object.keys(ao), ...Object.keys(bo)]);
      for (const k of keys) {
        if (!(k in ao)) changes.push(base("added", k, bo[k]));
        else if (!(k in bo)) changes.push(base("removed", k, ao[k]));
        else if (!deepEqual(ao[k], bo[k])) changes.push(base("changed", k, bo[k]));
      }
      continue;
    }

    // A reference list of scalars (performs, owns, requirements, …): one change per added/removed
    // name, so the delta names the specific Function/Requirement that moved.
    if (Array.isArray(a) || Array.isArray(b)) {
      // A Function's steps are ordered: compare them step by step, so an inserted step is one
      // added entry rather than the whole main path "changed".
      if (field === "steps") {
        for (const s of diffSteps(Array.isArray(a) ? a : [], Array.isArray(b) ? b : [])) {
          changes.push({ ...base(s.kind, s.name, s.value), implication: stepImplication(s.kind, s.value) });
        }
        continue;
      }
      const as = asSet(a), bs = asSet(b);
      const everyScalar = [...as, ...bs].every((x) => !x.startsWith("{") && !x.startsWith("["));
      if (everyScalar) {
        for (const name of bs) if (!as.has(name)) changes.push(base("added", name, name));
        for (const name of as) if (!bs.has(name)) changes.push(base("removed", name, name));
        continue;
      }
      // A list of objects: report as one whole-field change.
      changes.push(base(a === undefined ? "added" : b === undefined ? "removed" : "changed", undefined, b ?? a));
      continue;
    }

    // A scalar or nested object field (description, behavior, schema, serves, binding, result).
    changes.push(base(a === undefined ? "added" : b === undefined ? "removed" : "changed", undefined, b ?? a));
  }

  // Deterministic order: by field, then by name.
  changes.sort((x, y) => (x.field === y.field
    ? (x.name ?? "").localeCompare(y.name ?? "", undefined, { numeric: true })
    : x.field.localeCompare(y.field)));
  return changes;
}

// Step-by-step comparison of two ordered step lists: a longest-common-subsequence alignment, so an
// inserted or removed step is reported on its own and the steps around it stay unchanged. Within
// each run of differences, a removed step paired with an added one is reported as that step
// "changed". Positions are 1-based: in the new list for added/changed, in the old list for removed.
function diffSteps(from: unknown[], to: unknown[]): { kind: ChangeKind; name: string; value: unknown }[] {
  const A = from.map((s) => JSON.stringify(s)), B = to.map((s) => JSON.stringify(s));
  const n = A.length, m = B.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);

  const out: { kind: ChangeKind; name: string; value: unknown }[] = [];
  let removed: number[] = [], added: number[] = [];
  const flush = () => {
    const pairs = Math.min(removed.length, added.length);
    for (let k = 0; k < pairs; k++) out.push({ kind: "changed", name: `step ${added[k] + 1}`, value: to[added[k]] });
    for (const i of removed.slice(pairs)) out.push({ kind: "removed", name: `step ${i + 1}`, value: from[i] });
    for (const j of added.slice(pairs)) out.push({ kind: "added", name: `step ${j + 1}`, value: to[j] });
    removed = []; added = [];
  };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { flush(); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) added.push(j++);
    else removed.push(i++);
  }
  flush();
  return out;
}

function stepImplication(kind: ChangeKind, step: unknown): string {
  const s = isObj(step) ? step : {};
  const verb = ["calls", "uses", "reads", "modifies", "produces", "consumes"].find((v) => v in s);
  const target = verb ? String(s[verb]) : "a step";
  const what = verb ? `'${verb} ${target}'` : "a step";
  if (kind === "removed")
    return `Step ${what} removed from the main path — remove that call/access/publication; a removed calls/uses step drops its becomes mapping, so re-check the outcomes it fed.`;
  const per: Record<string, string> = {
    calls: "an in-process invocation of the callee at this position; its becomes map must name the callee's real outcomes",
    uses: "an outbound call through the named Interface's binding at this position, with Unreachable mapped to one of this Function's outcomes",
    reads: "read access to the Component's own store at this position",
    modifies: "a write to the Component's own store at this position",
    produces: "an event publication at this position, after the state change it reports",
    consumes: "a subscription that starts the Function (consumes is only ever the first step)",
  };
  const code = verb ? per[verb] : "the step's code";
  return kind === "added"
    ? `New step ${what} — ${code}.`
    : `Step ${what} changed — update ${code}; re-check ordering Guardrails and the outcomes it feeds.`;
}

// What changed about the element itself between two versions — beside its record: its name, type
// and System, whether it was removed, and its outgoing relationships. A side recorded before
// versions were complete carries no name/type/System/relationships; nothing is compared there,
// since an unknown is not a change.
export interface ElementMeta {
  name: string | null;
  elementType: string | null;
  systemId: string | null;
  relationships: { verb: string; toElementId: string }[] | null;
  deleted: boolean;
}

export function diffElementMeta(a: ElementMeta, b: ElementMeta, nameOf: (id: string) => string): Change[] {
  const out: Change[] = [];
  if (!a.deleted && b.deleted) {
    out.push({ field: "element", kind: "removed", implication:
      "The element was removed — every element that names it now holds a gap until the reference is removed or re-pointed; delete or move the code that realized it." });
  } else if (a.deleted && !b.deleted) {
    out.push({ field: "element", kind: "added", implication:
      "The element was restored under the same id — references to its name resolve again; re-check the code that realized it still exists." });
  }
  if (a.name != null && b.name != null) {
    if (a.name !== b.name) out.push({ field: "name", kind: "changed", value: b.name, implication:
      `Renamed from '${a.name}' — references are by name, so every element that still names '${a.name}' now holds a gap; update them, and rename the code symbols and contracts that carry the name.` });
    if (a.elementType !== b.elementType) out.push({ field: "elementType", kind: "changed", value: b.elementType, implication:
      `Element type changed from ${a.elementType} — a different kind of element with different fields, relationships and checks; treat it as a replacement in code.` });
    if (a.systemId !== b.systemId) out.push({ field: "systemId", kind: "changed", value: b.systemId, implication:
      "Moved to another System — its names now resolve in that System; allocation, exposure and calls that crossed the boundary become uses/consumes or contradictions." });
  }
  if (a.relationships && b.relationships && !a.deleted && !b.deleted) {
    const key = (r: { verb: string; toElementId: string }) => `${r.verb}\u0000${r.toElementId}`;
    const as = new Map(a.relationships.map((r) => [key(r), r])), bs = new Map(b.relationships.map((r) => [key(r), r]));
    const rel = (kind: ChangeKind, r: { verb: string; toElementId: string }): Change => ({
      field: "relationships", verb: r.verb, kind, name: nameOf(r.toElementId), value: { verb: r.verb, toElementId: r.toElementId },
      implication: kind === "added"
        ? `New '${r.verb}' edge to '${nameOf(r.toElementId)}' — the engine derives edges from the record, so this follows the record change above (or a reference that now resolves); check the dependency exists in code.`
        : `'${r.verb}' edge to '${nameOf(r.toElementId)}' gone — the dependency it stood for should be gone from code too (or the target no longer resolves: a gap).`,
    });
    for (const [k, r] of bs) if (!as.has(k)) out.push(rel("added", r));
    for (const [k, r] of as) if (!bs.has(k)) out.push(rel("removed", r));
  }
  return out;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
