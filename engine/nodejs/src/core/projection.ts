// Reading through a Change Set without applying it (Requirement: A Draft Is Read Where It Is Worked
// On; Guardrail: Draft Never Read As Current). The read functions Retrieve Element(s), Retrieve
// System Scope and Resolve Requirements/Guardrails take an optional Change Set:
//
//  - a draft is OVERLAID on the current model: each staged element or definition replaces the
//    current one (its staged record, or name and description), a staged new one is added, a
//    staged deletion is kept and marked removed. This is a few queries and takes no write lock —
//    applying a draft runs the whole commit and, against a remote database, takes tens of seconds.
//    Relationships the engine derives from a record (edges, "used by") stay the baseline's until
//    the draft commits; Check Model and the Diagram show the draft exactly, via the preview.
//  - a committed (or implemented) Change Set is read over the current model, marked with what it
//    changed; an element it removed is returned as its recorded last version, marked removed.
//
// Every element (and definition) read this way carries `change` when the Change Set touched it.
import { query } from "./db.js";
import { ElementType } from "./contour.js";
import { NoSuchChangeSet, NotFound } from "./errors.js";
import { changeMarks, type ChangeMark } from "./graphHistory.js";
import { allBundles, resolveBundles, type BundleView } from "./bundles.js";
import {
  allGuardrails, allRequirements, nameList, resolveGuardrails, resolveRequirements, retrieveElements, retrieveSystemScope,
  type DefinitionRow, type ElementRow, type RecordRow, type RelationshipRow, type ScopeEntry, type VersionRow,
} from "./service.js";

interface CsRow { id: string; system_id: string; status: string; title: string }
interface StagedRow {
  target_kind: "Element" | "Requirement" | "Guardrail" | "Bundle"; target_id: string; operation: "store" | "delete";
  base_version: number; payload: Record<string, unknown> | null;
}
type Marked<T> = T & { change?: ChangeMark };
export type ProjectedElement = {
  element: Marked<ElementRow>; record: RecordRow | null; relationships: RelationshipRow[];
};

async function loadCs(id: string): Promise<CsRow> {
  const cs = (await query<CsRow>("SELECT id, system_id, status, title FROM contour_change_set WHERE id::text = $1", [id])).rows[0];
  if (!cs || cs.status === "abandoned") throw new NoSuchChangeSet(`No Change Set has id ${id}`);
  return cs;
}
const stagedOf = async (csId: string, kind?: string) => (await query<StagedRow>(
  `SELECT target_kind, target_id, operation, base_version, payload FROM contour_staged_change
   WHERE change_set_id = $1 AND ($2::text IS NULL OR target_kind = $2) ORDER BY seq`, [csId, kind ?? null])).rows;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

// The recorded last version of a removed element, as an element read.
async function removedElement(id: string): Promise<ProjectedElement | null> {
  const row = (await query<VersionRow>(
    `SELECT * FROM contour_element_version WHERE element_id::text = $1 AND NOT deleted ORDER BY version DESC LIMIT 1`, [id])).rows[0];
  if (!row) return null;
  return {
    element: {
      id: row.element_id, name: row.name ?? "", version: row.version, system_id: row.system_id,
      element_type: row.element_type ?? "", created_at: row.created_at, updated_at: row.authored_at ?? row.created_at,
      change: "removed",
    },
    record: { id: "", element_id: row.element_id, body: row.body },
    relationships: [],
  };
}

// --- Retrieve Elements (and Retrieve Element) through a Change Set ------------------------------
export async function retrieveElementsThrough(ids: string[], changeSetId: string): Promise<ProjectedElement[]> {
  const cs = await loadCs(changeSetId);
  const base = await retrieveElements(ids);
  const byId = new Map(base.map((g) => [g.element.id, g as ProjectedElement]));

  if (cs.status === "draft") {
    for (const s of await stagedOf(cs.id, "Element")) {
      if (!ids.includes(s.target_id)) continue;
      const cur = byId.get(s.target_id);
      const p = s.payload ?? {};
      if (s.operation === "delete") {
        if (cur) cur.element = { ...cur.element, change: "removed" };
        continue;
      }
      const record = (p.record ?? {}) as Record<string, unknown>;
      if (cur) {
        const changed = !same(cur.record?.body, record) || cur.element.name !== p.name;
        byId.set(s.target_id, {
          element: { ...cur.element, name: String(p.name), ...(changed ? { change: "changed" } : {}) },
          record: { id: cur.record?.id ?? "", element_id: s.target_id, body: record },
          relationships: cur.relationships, // derived edges stay the baseline's until commit
        });
      } else {
        const now = new Date();
        byId.set(s.target_id, {
          element: {
            id: s.target_id, name: String(p.name), version: 0, element_type: String(p.elementType),
            system_id: p.elementType === ElementType.System ? null : cs.system_id,
            created_at: now, updated_at: now, change: "added",
          },
          record: { id: "", element_id: s.target_id, body: record },
          relationships: [],
        });
      }
    }
  } else {
    const marks = await changeMarks(cs.id, true, true);
    for (const id of ids) {
      const m = marks.nodes.get(id);
      if (!m) continue;
      const cur = byId.get(id);
      if (cur) cur.element = { ...cur.element, change: m.change };
      else if (m.change === "removed") { const r = await removedElement(id); if (r) byId.set(id, r); }
    }
  }
  return ids.map((i) => byId.get(i)).filter((g): g is ProjectedElement => !!g);
}

export async function retrieveElementThrough(id: string, changeSetId: string): Promise<ProjectedElement> {
  const [got] = await retrieveElementsThrough([id], changeSetId);
  if (!got) throw new NotFound(`No element has id ${id}`);
  return got;
}

// --- Retrieve System Scope through a Change Set ---------------------------------------------------
export type ProjectedScope = {
  system: { id: string; name: string; elementType: string };
  elements: Marked<ScopeEntry>[];
  changeSet: { id: string; title: string; status: string; systemId: string };
};

const entryOf = (id: string, name: string, elementType: string, body: Record<string, unknown>): ScopeEntry => ({
  id, name, elementType,
  uses: nameList(body.uses), performs: nameList(body.performs),
  requirements: nameList(body.requirements), guardrails: nameList(body.guardrails), bundles: nameList(body.bundles),
});

export async function retrieveSystemScopeThrough(systemId: string, changeSetId: string): Promise<ProjectedScope> {
  const cs = await loadCs(changeSetId);
  const base = await retrieveSystemScope(systemId);
  const changeSet = { id: cs.id, title: cs.title, status: cs.status, systemId: cs.system_id };
  // A Change Set projects only its own System; another System is read as it is.
  if (cs.system_id !== base.system.id) return { ...base, changeSet };
  const byId = new Map(base.elements.map((e) => [e.id, e as Marked<ScopeEntry>]));

  if (cs.status === "draft") {
    const staged = await stagedOf(cs.id, "Element");
    const live = staged.length ? new Map((await query<{ element_id: string; body: Record<string, unknown> }>(
      "SELECT element_id, body FROM contour_record WHERE element_id = ANY($1::uuid[])",
      [staged.map((s) => s.target_id)])).rows.map((r) => [r.element_id, r.body])) : new Map();
    for (const s of staged) {
      const cur = byId.get(s.target_id);
      const p = s.payload ?? {};
      if (s.operation === "delete") { if (cur) byId.set(s.target_id, { ...cur, change: "removed" }); continue; }
      const body = (p.record ?? {}) as Record<string, unknown>;
      const entry = entryOf(s.target_id, String(p.name), String(p.elementType), body);
      const change: ChangeMark | undefined = !cur ? "added"
        : (!same(live.get(s.target_id), body) || cur.name !== p.name) ? "changed" : undefined;
      byId.set(s.target_id, change ? { ...entry, change } : entry);
    }
  } else {
    const marks = await changeMarks(cs.id, true, true);
    for (const [id, m] of marks.nodes) {
      const cur = byId.get(id);
      if (cur) { byId.set(id, { ...cur, change: m.change }); continue; }
      if (m.change !== "removed" || (m.systemId !== base.system.id && id !== base.system.id)) continue;
      const r = await removedElement(id);
      if (r) byId.set(id, { ...entryOf(id, r.element.name, r.element.element_type, r.record?.body ?? {}), change: "removed" });
    }
  }
  const elements = [...byId.values()].sort((a, b) =>
    a.elementType === b.elementType ? a.name.localeCompare(b.name) : a.elementType.localeCompare(b.elementType));
  const sys = byId.get(base.system.id);
  return { system: { ...base.system, name: sys?.name ?? base.system.name }, elements, changeSet };
}

// --- Resolve Requirements / Guardrails / Bundles through a Change Set -----------------------------
// A System's own definitions (and the Bundles it reaches), read through a Change Set of that System.
// `names` null = all of them (referenced or not), the staged new ones of a draft included.
async function resolveThrough(
  kind: "Requirement" | "Guardrail", names: string[] | null, changeSetId: string, systemId?: string | null,
): Promise<Marked<DefinitionRow>[]> {
  const cs = await loadCs(changeSetId);
  const sys = systemId ?? cs.system_id;
  const base = names === null
    ? (kind === "Requirement" ? await allRequirements(sys) : await allGuardrails(sys))
    : (kind === "Requirement" ? await resolveRequirements(names, sys) : await resolveGuardrails(names, sys));
  if (cs.status !== "draft" || sys !== cs.system_id) return base;
  const byName = new Map(base.map((d) => [d.name, d as Marked<DefinitionRow>]));
  const byId = new Map(base.map((d) => [d.id, d as Marked<DefinitionRow>]));
  for (const s of await stagedOf(cs.id, kind)) {
    const p = s.payload ?? {};
    const cur = byId.get(s.target_id) ?? (typeof p.name === "string" ? byName.get(p.name) : undefined);
    if (s.operation === "delete") { if (cur) byName.set(cur.name, { ...cur, change: "removed" }); continue; }
    const name = String(p.name), description = String(p.description);
    if (names && !names.includes(name) && !(cur && names.includes(cur.name))) continue;
    if (cur) byName.delete(cur.name);
    const now = new Date();
    byName.set(name, {
      ...(cur ?? { id: s.target_id, version: 0, created_at: now, updated_at: now, system_id: cs.system_id, bundle_id: null, category: null, status: "active" }),
      name, description,
      ...(p.category !== undefined ? { category: p.category as string | null } : {}),
      ...(p.status ? { status: String(p.status) } : {}),
      change: cur ? "changed" : "added",
    } as Marked<DefinitionRow>);
  }
  return [...byName.values()];
}
export const resolveRequirementsThrough = (names: string[] | null, cs: string, systemId?: string | null) => resolveThrough("Requirement", names, cs, systemId);
export const resolveGuardrailsThrough = (names: string[] | null, cs: string, systemId?: string | null) => resolveThrough("Guardrail", names, cs, systemId);

// `names` null = every Bundle the System reaches (its own and the global ones), staged new ones included.
export async function resolveBundlesThrough(names: string[] | null, changeSetId: string, systemId?: string | null): Promise<Marked<BundleView>[]> {
  const cs = await loadCs(changeSetId);
  const sys = systemId ?? cs.system_id;
  const base = names === null ? await allBundles(sys) : await resolveBundles(names, sys);
  if (cs.status !== "draft" || sys !== cs.system_id) return base;
  const byName = new Map(base.map((b) => [b.name, b as Marked<BundleView>]));
  const byId = new Map(base.map((b) => [b.id, b as Marked<BundleView>]));
  for (const s of await stagedOf(cs.id, "Bundle")) {
    const p = s.payload ?? {};
    const cur = byId.get(s.target_id) ?? (typeof p.name === "string" ? byName.get(p.name) : undefined);
    if (s.operation === "delete") { if (cur) byName.set(cur.name, { ...cur, change: "removed" }); continue; }
    const name = String(p.name);
    if (names && !names.includes(name) && !(cur && names.includes(cur.name))) continue;
    if (cur) byName.delete(cur.name);
    const now = new Date();
    const list = (v: unknown, fallback: string[]) => (Array.isArray(v) ? v.map(String) : fallback);
    byName.set(name, {
      ...(cur ?? { id: s.target_id, version: 0, created_at: now, updated_at: now, system_id: cs.system_id, category: null, status: "active", description: "", requirements: [], guardrails: [], bundles: [] }),
      name, description: String(p.description ?? cur?.description ?? ""),
      category: (p.category !== undefined ? p.category : cur?.category ?? null) as string | null,
      status: String(p.status ?? cur?.status ?? "active"),
      requirements: list(p.requirements, cur?.requirements ?? []), guardrails: list(p.guardrails, cur?.guardrails ?? []),
      bundles: list(p.bundles, cur?.bundles ?? []),
      change: cur ? "changed" : "added",
    } as Marked<BundleView>);
  }
  return [...byName.values()];
}
