// Effective sets (contour.md 3.6 "How they apply", 3.7 gaps; Contour v0.7).
//
// What binds an element is its effective set: the Requirements it references directly or through
// Bundles; the Guardrails it references directly, through Bundles, or inherits from what contains it
// (System -> every element; Component -> what it performs, owns, produces and the Interfaces on it);
// and, for an Interface, the Requirements and Guardrails of the Actor it serves. A rule reached by
// several paths is one entry listing every path. Requirements never flow down.
//
// computeEffective is pure over an EffectiveModel; loadEffectiveModel reads one System's slice (its
// elements, its own definitions, its Bundles and the global ones) through db.query, so it also reads
// the uncommitted state of an open transaction (runOnClient).
import type { PoolClient, QueryResultRow } from "pg";
import { query } from "./db.js";
import { ElementType, Verb } from "./contour.js";

export type DefKind = "Requirement" | "Guardrail";

export interface EDef {
  id: string; kind: DefKind; name: string;
  // The name it is reported by: a global Bundle's member is `Bundle › Name`.
  display: string;
  status: string; category: string | null; description: string;
  systemId: string | null; bundleId: string | null;
}
export interface EBundle {
  id: string; name: string; systemId: string | null; status: string; category: string | null;
  includes: string[]; // ids of the Bundles it includes
  members: { kind: DefKind; id: string }[];
}
export interface EElement { id: string; name: string; type: string; body: Record<string, unknown> }

export interface EffectiveModel {
  systemId: string;
  elements: EElement[];
  rels: { from: string; to: string; verb: string }[];
  defs: Map<string, EDef>;
  bundles: Map<string, EBundle>;
  // Names within the System's reach: its own definitions, and every Bundle (its own or global).
  ownDefByName: Map<string, string>; // `${kind}:${name}` -> def id
  bundleByName: Map<string, string>;
}

export interface EffEntry { kind: DefKind; id: string; name: string; status: string; provenance: string[] }
export interface Effective { requirements: EffEntry[]; guardrails: EffEntry[] }

export function names(v: unknown): string[] {
  if (v == null) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.map(String);
  return [];
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------
export async function loadEffectiveModel(systemId: string, client?: PoolClient): Promise<EffectiveModel> {
  const q = <T extends QueryResultRow>(text: string, params: unknown[] = []) =>
    client ? client.query<T>(text, params) : query<T>(text, params);
  const els = (await q<{ id: string; name: string; element_type: string; body: Record<string, unknown> | null }>(
    `SELECT e.id, e.name, e.element_type, r.body FROM contour_element e LEFT JOIN contour_record r ON r.element_id = e.id
     WHERE COALESCE(e.system_id, e.id) = $1`, [systemId])).rows;
  const ids = els.map((e) => e.id);
  const rels = (await q<{ from_element_id: string; to_element_id: string; verb: string }>(
    `SELECT from_element_id, to_element_id, verb FROM contour_relationship
     WHERE from_element_id = ANY($1::uuid[]) AND to_element_id = ANY($1::uuid[])
       AND verb IN ('performs', 'owns', 'produces', 'exposes')`, [ids])).rows;

  const bundleRows = (await q<{
    id: string; name: string; system_id: string | null; status: string; category: string | null;
  }>(
    "SELECT id, name, system_id, status, category FROM contour_bundle WHERE system_id = $1 OR system_id IS NULL", [systemId])).rows;
  const bundleIds = bundleRows.map((b) => b.id);
  const includes = (await q<{ bundle_id: string; included_bundle_id: string }>(
    "SELECT bundle_id, included_bundle_id FROM contour_bundle_include WHERE bundle_id = ANY($1::uuid[])", [bundleIds])).rows;
  const memberRows = (await q<{ bundle_id: string; kind: DefKind; definition_id: string }>(
    "SELECT bundle_id, kind, definition_id FROM contour_bundle_member WHERE bundle_id = ANY($1::uuid[])", [bundleIds])).rows;

  const defs = new Map<string, EDef>();
  const bundleName = new Map(bundleRows.map((b) => [b.id, b.name]));
  for (const [kind, table] of [["Requirement", "contour_requirement"], ["Guardrail", "contour_guardrail"]] as const) {
    const rows = (await q<{
      id: string; name: string; description: string; status: string; category: string | null;
      system_id: string | null; bundle_id: string | null;
    }>(
      `SELECT id, name, description, status, category, system_id, bundle_id FROM ${table}
       WHERE system_id = $1 OR bundle_id = ANY($2::uuid[])`, [systemId, bundleIds])).rows;
    for (const d of rows) {
      defs.set(d.id, {
        id: d.id, kind, name: d.name, status: d.status, category: d.category, description: d.description,
        systemId: d.system_id, bundleId: d.bundle_id,
        display: d.bundle_id ? `${bundleName.get(d.bundle_id) ?? "?"} › ${d.name}` : d.name,
      });
    }
  }

  const bundles = new Map<string, EBundle>();
  for (const b of bundleRows) {
    bundles.set(b.id, {
      id: b.id, name: b.name, systemId: b.system_id, status: b.status, category: b.category, includes: [], members: [],
    });
  }
  for (const i of includes) bundles.get(i.bundle_id)?.includes.push(i.included_bundle_id);
  for (const m of memberRows) bundles.get(m.bundle_id)?.members.push({ kind: m.kind, id: m.definition_id });
  for (const d of defs.values()) if (d.bundleId) bundles.get(d.bundleId)?.members.push({ kind: d.kind, id: d.id });

  const ownDefByName = new Map<string, string>();
  for (const d of defs.values()) if (d.systemId === systemId) ownDefByName.set(`${d.kind}:${d.name}`, d.id);
  return {
    systemId,
    elements: els.map((e) => ({ id: e.id, name: e.name, type: e.element_type, body: e.body ?? {} })),
    rels: rels.map((r) => ({ from: r.from_element_id, to: r.to_element_id, verb: r.verb })),
    defs, bundles, ownDefByName,
    bundleByName: new Map(bundleRows.map((b) => [b.name, b.id])),
  };
}

// ---------------------------------------------------------------------------------------------
// Bundle expansion
// ---------------------------------------------------------------------------------------------
export interface Expanded { kind: DefKind; id: string; path: string[] }

// A Bundle applied whole, with every Bundle it includes. Cycle-safe (a Bundle on the current path is
// not entered again); a rule reached by several paths is returned once per path.
export function expandBundle(m: EffectiveModel, bundleId: string): Expanded[] {
  const out: Expanded[] = [];
  const walk = (id: string, path: string[]) => {
    const b = m.bundles.get(id);
    if (!b || path.includes(b.name)) return;
    const here = [...path, b.name];
    for (const mem of b.members) out.push({ kind: mem.kind, id: mem.id, path: here });
    for (const inc of b.includes) walk(inc, here);
  };
  walk(bundleId, []);
  return out;
}

// The Bundle ids reachable from `bundleId`, itself first. Used for impact and for cycle checks.
export function reachableBundles(includes: Map<string, string[]>, from: string): Set<string> {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const n of includes.get(id) ?? []) stack.push(n);
  }
  return seen;
}

// ---------------------------------------------------------------------------------------------
// Effective sets
// ---------------------------------------------------------------------------------------------
type Own = { req: Map<string, string[]>; grd: Map<string, string[]> };
const add = (map: Map<string, string[]>, id: string, prov: string) => {
  const list = map.get(id);
  if (!list) map.set(id, [prov]);
  else if (!list.includes(prov)) list.push(prov);
};

// What an element references itself: directly, and through its Bundles.
function ownSet(m: EffectiveModel, el: EElement): Own {
  const own: Own = { req: new Map(), grd: new Map() };
  for (const n of names(el.body.requirements)) {
    const id = m.ownDefByName.get(`Requirement:${n}`);
    if (id) add(own.req, id, "direct");
  }
  for (const n of names(el.body.guardrails)) {
    const id = m.ownDefByName.get(`Guardrail:${n}`);
    if (id) add(own.grd, id, "direct");
  }
  for (const n of names(el.body.bundles)) {
    const bid = m.bundleByName.get(n);
    if (!bid) continue;
    for (const x of expandBundle(m, bid)) add(x.kind === "Requirement" ? own.req : own.grd, x.id, `via ${x.path.join(" → ")}`);
  }
  return own;
}

export function computeEffective(m: EffectiveModel): Map<string, Effective> {
  const byId = new Map(m.elements.map((e) => [e.id, e]));
  const byTypeName = (t: string, n: string) => m.elements.find((e) => e.type === t && e.name === n);
  const owns = new Map(m.elements.map((e) => [e.id, ownSet(m, e)]));
  const system = m.elements.find((e) => e.type === ElementType.System && e.id === m.systemId);

  // Component of each element, by containment (performs / owns / produces); an Interface sits on the
  // Component that performs what it exposes.
  const compOf = new Map<string, string>();
  for (const r of m.rels) {
    if (r.verb === Verb.performs || r.verb === Verb.owns || r.verb === Verb.produces) {
      if (byId.get(r.from)?.type === ElementType.Component) compOf.set(r.to, r.from);
    }
  }
  for (const r of m.rels) {
    if (r.verb === Verb.exposes && !compOf.has(r.from)) {
      const c = compOf.get(r.to);
      if (c && byId.get(r.from)?.type === ElementType.Interface) compOf.set(r.from, c);
    }
  }

  const out = new Map<string, Effective>();
  for (const el of m.elements) {
    const req = new Map<string, string[]>();
    const grd = new Map<string, string[]>();
    const merge = (target: Map<string, string[]>, src: Map<string, string[]>, label: (p: string) => string) => {
      for (const [id, provs] of src) for (const p of provs) add(target, id, label(p));
    };
    const own = owns.get(el.id)!;
    merge(req, own.req, (p) => p);
    merge(grd, own.grd, (p) => p);
    const from = (what: string) => (p: string) => (p === "direct" ? what : `${what}, ${p}`);

    if (system && el.id !== system.id) merge(grd, owns.get(system.id)!.grd, from(`inherited from ${system.name}`));
    const compId = compOf.get(el.id);
    const comp = compId ? byId.get(compId) : undefined;
    if (comp && comp.id !== el.id) merge(grd, owns.get(comp.id)!.grd, from(`inherited from ${comp.name}`));
    if (el.type === ElementType.Interface && typeof el.body.serves === "string") {
      const actor = byTypeName(ElementType.Actor, el.body.serves);
      if (actor) {
        const a = owns.get(actor.id)!;
        merge(req, a.req, from(`from Actor ${actor.name}`));
        merge(grd, a.grd, from(`from Actor ${actor.name}`));
      }
    }
    const entries = (map: Map<string, string[]>): EffEntry[] => [...map].map(([id, provenance]) => {
      const d = m.defs.get(id)!;
      return { kind: d.kind, id, name: d.display, status: d.status, provenance };
    }).filter((e) => !!m.defs.get(e.id)).sort((a, b) => a.name.localeCompare(b.name));
    out.set(el.id, { requirements: entries(req), guardrails: entries(grd) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Contradiction (check 11) and gaps
// ---------------------------------------------------------------------------------------------
export interface Finding { rule: string; finding: string }
export interface GapFinding extends Finding { topDown: string; bottomUp: string }

// Check 11: every name in `requirements`, `guardrails` and `bundles` resolves within the element's
// reach (a definition or Bundle of its own System, or a global Bundle), and no Bundle includes itself.
export function reachContradictions(m: EffectiveModel): Finding[] {
  const out: Finding[] = [];
  for (const el of m.elements) {
    for (const n of names(el.body.requirements)) if (!m.ownDefByName.has(`Requirement:${n}`))
      out.push({ rule: "references resolve within reach", finding: `${el.type} '${el.name}' references Requirement '${n}', which is not a Requirement of this System.` });
    for (const n of names(el.body.guardrails)) if (!m.ownDefByName.has(`Guardrail:${n}`))
      out.push({ rule: "references resolve within reach", finding: `${el.type} '${el.name}' references Guardrail '${n}', which is not a Guardrail of this System.` });
    for (const n of names(el.body.bundles)) if (!m.bundleByName.has(n))
      out.push({ rule: "references resolve within reach", finding: `${el.type} '${el.name}' references Bundle '${n}', which is neither a Bundle of this System nor a global Bundle.` });
  }
  const inc = new Map([...m.bundles].map(([id, b]) => [id, b.includes]));
  for (const b of m.bundles.values()) {
    if (b.systemId !== m.systemId) continue;
    for (const i of b.includes) {
      if (reachableBundles(inc, i).has(b.id))
        out.push({ rule: "no Bundle includes itself", finding: `Bundle '${b.name}' includes itself through '${m.bundles.get(i)?.name}'.` });
      const t = m.bundles.get(i);
      if (t && t.systemId !== null && t.systemId !== m.systemId)
        out.push({ rule: "references resolve within reach", finding: `Bundle '${b.name}' includes '${t.name}', a Bundle of another System.` });
    }
  }
  return out;
}

export function effectiveGaps(m: EffectiveModel, eff: Map<string, Effective>): GapFinding[] {
  const gaps: GapFinding[] = [];
  for (const el of m.elements) {
    const e = eff.get(el.id);
    if (!e) continue;
    for (const x of [...e.requirements, ...e.guardrails]) {
      if (x.status === "deprecated") gaps.push({
        rule: "deprecated definition in effect",
        finding: `${x.kind} '${x.name}' is deprecated but still binds ${el.type} '${el.name}' (${x.provenance.join("; ")}).`,
        topDown: `replace '${x.name}' with its successor or remove the reference`,
        bottomUp: `confirm nothing in the code still relies on '${x.name}', then stop referencing it`,
      });
      if (x.provenance.includes("direct") && x.provenance.length > 1) gaps.push({
        rule: "redundant reference",
        finding: `${el.type} '${el.name}' lists ${x.kind} '${x.name}', which already binds it (${x.provenance.filter((p) => p !== "direct").join("; ")}).`,
        topDown: `drop the direct reference to '${x.name}' from '${el.name}'`,
        bottomUp: `drop the direct reference to '${x.name}' from '${el.name}'; its effective set already holds it`,
      });
    }
  }
  return gaps;
}

// What an element gains and loses between two effective-set computations (a Change Set's before and
// after). Entries are compared by definition id, reported by name with their provenance.
export interface EffectiveDelta {
  id: string; name: string; elementType: string;
  gained: { kind: DefKind; name: string; provenance: string[] }[];
  lost: { kind: DefKind; name: string; provenance: string[] }[];
}
export function effectiveDelta(
  before: { m: EffectiveModel; eff: Map<string, Effective> }, after: { m: EffectiveModel; eff: Map<string, Effective> },
): EffectiveDelta[] {
  const out: EffectiveDelta[] = [];
  for (const el of after.m.elements) {
    const b = before.eff.get(el.id);
    const a = after.eff.get(el.id);
    if (!a) continue;
    const key = (x: EffEntry) => `${x.kind}:${x.id}`;
    const bset = new Map((b ? [...b.requirements, ...b.guardrails] : []).map((x) => [key(x), x]));
    const aset = new Map([...a.requirements, ...a.guardrails].map((x) => [key(x), x]));
    const gained = [...aset].filter(([k]) => !bset.has(k)).map(([, x]) => ({ kind: x.kind, name: x.name, provenance: x.provenance }));
    const lost = [...bset].filter(([k]) => !aset.has(k)).map(([, x]) => ({ kind: x.kind, name: x.name, provenance: x.provenance }));
    if (gained.length || lost.length) out.push({ id: el.id, name: el.name, elementType: el.type, gained, lost });
  }
  return out;
}
