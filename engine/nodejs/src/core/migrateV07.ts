// One-time data migration to Contour v0.7 (contour.md 3.6): give every existing Requirement and
// Guardrail a home and pack them into Bundles. Run once, inside migrate()'s transaction, guarded by
// contour_schema_migration.
//
// Before v0.7 a definition lived in one flat namespace and was referenced by name. After it, a
// definition has exactly one home — a System, or a global Bundle — and a name unique within it.
//
//   1. A definition referenced by exactly one System becomes that System's own.
//   2. A definition referenced by several Systems becomes the member of a global Bundle of one,
//      named after it; every element that listed it now lists the Bundle (`bundles`).
//   3. A definition no element references is parked, not deleted, in the global Bundle
//      `Unassigned (pre-v0.7)`. A Bundle applies only where an element references it, so parking binds nothing.
//   4. Within a System, definitions that exactly the same set of (two or more) elements reference
//      are packed into a System Bundle, and those elements list the Bundle instead of each
//      definition. The elements' effective sets do not change.
//   5. References to names that are not defined anywhere are left as they are: they are
//      contradictions of the record (check 11), not something to invent text for.
//
// Every element rewritten gets a new version tagged with the migration, so history shows it.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { appendDefinitionVersion } from "./service.js";
import { recordSearchText } from "./searchText.js";

export const V07_MIGRATION_ID = "contour-v0.7-bundles";
export const UNASSIGNED_BUNDLE = "Unassigned (pre-v0.7)";
const NOTE = "Contour v0.7 migration: definitions packed into Bundles";
const BY = "contour-v0.7-migration";

type Body = Record<string, unknown>;
interface Legacy { id: string; kind: "Requirement" | "Guardrail"; name: string; description: string }
interface El { id: string; name: string; type: string; sys: string; body: Body }

export interface V07Report {
  systemDefinitions: number;
  sharedBundles: number;
  unassigned: number;
  systemBundles: number;
  packedDefinitions: number;
  elementsRewritten: number;
  undefinedReferences: number;
}

const FIELD = { Requirement: "requirements", Guardrail: "guardrails" } as const;
const TABLE = { Requirement: "contour_requirement", Guardrail: "contour_guardrail" } as const;
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);

export async function migrateToV07(c: PoolClient): Promise<V07Report> {
  const report: V07Report = {
    systemDefinitions: 0, sharedBundles: 0, unassigned: 0, systemBundles: 0, packedDefinitions: 0,
    elementsRewritten: 0, undefinedReferences: 0,
  };

  const legacy: Legacy[] = [];
  for (const kind of ["Requirement", "Guardrail"] as const) {
    const rows = (await c.query<{ id: string; name: string; description: string }>(
      `SELECT id, name, description FROM ${TABLE[kind]} WHERE system_id IS NULL AND bundle_id IS NULL ORDER BY name`)).rows;
    legacy.push(...rows.map((r) => ({ ...r, kind })));
  }

  const els: El[] = (await c.query<{ id: string; name: string; element_type: string; sys: string; body: Body }>(
    `SELECT e.id, e.name, e.element_type, COALESCE(e.system_id, e.id) AS sys, r.body
     FROM contour_element e JOIN contour_record r ON r.element_id = e.id ORDER BY e.name, e.id`)).rows
    .map((r) => ({ id: r.id, name: r.name, type: r.element_type, sys: r.sys, body: structuredClone(r.body ?? {}) }));
  const sysName = new Map((await c.query<{ id: string; name: string }>(
    "SELECT id, name FROM contour_element WHERE element_type = 'System'")).rows.map((r) => [r.id, r.name]));

  const usedBundleNames = new Set((await c.query<{ name: string }>("SELECT name FROM contour_bundle")).rows.map((r) => r.name));
  const uniqueName = (base: string) => {
    let n = base.slice(0, 500), i = 2;
    while (usedBundleNames.has(n)) n = `${base.slice(0, 490)} (${i++})`;
    usedBundleNames.add(n);
    return n;
  };

  const touched = new Map<string, El>();
  const rewrite = (el: El, field: string, remove: string[], addBundle?: string) => {
    if (remove.length) {
      const rest = list(el.body[field]).filter((n) => !remove.includes(n));
      if (rest.length) el.body[field] = rest; else delete el.body[field];
    }
    if (addBundle) {
      const b = list(el.body.bundles);
      if (!b.includes(addBundle)) el.body.bundles = [...b, addBundle];
    }
    touched.set(el.id, el);
  };

  const createBundle = async (
    name: string, systemId: string | null, description: string,
    members: { kind: "Requirement" | "Guardrail"; id: string }[], category: string | null = null,
  ): Promise<string> => {
    const id = randomUUID();
    await c.query(
      `INSERT INTO contour_bundle (id, name, system_id, category, description, status, version, search_tsv)
       VALUES ($1, $2, $3, $4, $5, 'active', 1, to_tsvector('english', $6))`,
      [id, name, systemId, category, description, `${name} ${description}`]);
    if (systemId) for (const m of members) {
      await c.query("INSERT INTO contour_bundle_member (bundle_id, kind, definition_id) VALUES ($1, $2, $3)", [id, m.kind, m.id]);
    }
    await appendDefinitionVersion(c, "Bundle", { id, version: 1, name, description }, {
      changeNote: NOTE, changedBy: BY,
      body: { category, status: "active", systemId, requirements: [], guardrails: [], bundles: [] },
    });
    return id;
  };

  // Who references each legacy definition, per System.
  const referencedBy = new Map<string, Map<string, El[]>>(); // `${kind}:${name}` -> system -> elements
  for (const el of els) {
    for (const kind of ["Requirement", "Guardrail"] as const) {
      for (const n of list(el.body[FIELD[kind]])) {
        const k = `${kind}:${n}`;
        const bySys = referencedBy.get(k) ?? new Map<string, El[]>();
        bySys.set(el.sys, [...(bySys.get(el.sys) ?? []), el]);
        referencedBy.set(k, bySys);
      }
    }
  }

  // 1-3. Homes.
  let unassignedId: string | null = null;
  const homed = new Map<string, { kind: "Requirement" | "Guardrail"; id: string; name: string; sys: string }[]>(); // sys -> definitions
  for (const d of legacy) {
    const bySys = referencedBy.get(`${d.kind}:${d.name}`) ?? new Map<string, El[]>();
    if (bySys.size === 1) {
      const [sys] = [...bySys.keys()];
      await c.query(`UPDATE ${TABLE[d.kind]} SET system_id = $2 WHERE id = $1`, [d.id, sys]);
      homed.set(sys, [...(homed.get(sys) ?? []), { kind: d.kind, id: d.id, name: d.name, sys }]);
      report.systemDefinitions++;
    } else if (bySys.size > 1) {
      const systems = [...bySys.keys()].map((s) => sysName.get(s) ?? s).sort();
      const bid = await createBundle(uniqueName(d.name), null,
        `Shared by ${systems.join(", ")}: a ${d.kind} that several Systems referenced, moved into the shared library by the Contour v0.7 migration.`, []);
      await c.query(`UPDATE ${TABLE[d.kind]} SET bundle_id = $2 WHERE id = $1`, [d.id, bid]);
      const bname = (await c.query<{ name: string }>("SELECT name FROM contour_bundle WHERE id = $1", [bid])).rows[0].name;
      for (const elements of bySys.values()) for (const el of elements) rewrite(el, FIELD[d.kind], [d.name], bname);
      report.sharedBundles++;
    } else {
      if (!unassignedId) {
        const existing = (await c.query<{ id: string }>("SELECT id FROM contour_bundle WHERE name = $1 AND system_id IS NULL", [UNASSIGNED_BUNDLE])).rows[0];
        usedBundleNames.add(UNASSIGNED_BUNDLE);
        unassignedId = existing?.id ?? await createBundle(UNASSIGNED_BUNDLE, null,
          "Definitions no element referenced when Contour v0.7 introduced homes. Parked here, not deleted; a Bundle binds nothing until an element references it. Move each to its System, or delete it.", []);
      }
      await c.query(`UPDATE ${TABLE[d.kind]} SET bundle_id = $2 WHERE id = $1`, [d.id, unassignedId]);
      report.unassigned++;
    }
  }

  // 4. Pack definitions that exactly the same elements (two or more) reference, per System.
  for (const [sys, defs] of [...homed].sort((a, b) => a[0].localeCompare(b[0]))) {
    const groups = new Map<string, { elements: El[]; defs: typeof defs }>();
    for (const d of defs) {
      const elements = (referencedBy.get(`${d.kind}:${d.name}`)?.get(sys) ?? []);
      if (elements.length < 2) continue;
      const key = elements.map((e) => e.id).sort().join(",");
      const g = groups.get(key) ?? { elements, defs: [] };
      g.defs.push(d);
      groups.set(key, g);
    }
    for (const g of [...groups.values()].sort((a, b) => a.defs[0].name.localeCompare(b.defs[0].name))) {
      if (g.defs.length < 2) continue;
      const ds = [...g.defs].sort((a, b) => a.name.localeCompare(b.name));
      const label = ds.length === 2 ? `${ds[0].name} and 1 more` : `${ds[0].name} and ${ds.length - 1} more`;
      const reqN = ds.filter((d) => d.kind === "Requirement").length;
      const bname = uniqueName(label);
      const bid = await createBundle(bname, sys,
        `${ds.length} rules (${reqN} Requirements, ${ds.length - reqN} Guardrails) that the same ${g.elements.length} elements all answer to, packed into one Bundle by the Contour v0.7 migration. Rename it to say what the rules are for.`,
        ds.map((d) => ({ kind: d.kind, id: d.id })));
      // Record what the Bundle holds in its version, by name.
      await c.query(
        `UPDATE contour_definition_version SET body = $2::jsonb WHERE definition_id = $1 AND version = 1`,
        [bid, JSON.stringify({ category: null, status: "active", systemId: sys,
          requirements: ds.filter((d) => d.kind === "Requirement").map((d) => d.name),
          guardrails: ds.filter((d) => d.kind === "Guardrail").map((d) => d.name), bundles: [] })]);
      for (const el of g.elements) {
        rewrite(el, "requirements", ds.filter((d) => d.kind === "Requirement").map((d) => d.name), bname);
        rewrite(el, "guardrails", ds.filter((d) => d.kind === "Guardrail").map((d) => d.name), bname);
      }
      report.systemBundles++;
      report.packedDefinitions += ds.length;
    }
  }

  // The version a global Bundle was created at lists the members it holds.
  for (const b of (await c.query<{ id: string }>("SELECT id FROM contour_bundle WHERE system_id IS NULL")).rows) {
    const reqs = (await c.query<{ name: string }>("SELECT name FROM contour_requirement WHERE bundle_id = $1 ORDER BY name", [b.id])).rows.map((r) => r.name);
    const grds = (await c.query<{ name: string }>("SELECT name FROM contour_guardrail WHERE bundle_id = $1 ORDER BY name", [b.id])).rows.map((r) => r.name);
    await c.query(
      `UPDATE contour_definition_version SET body = $2::jsonb WHERE definition_id = $1 AND version = 1 AND changed_by = $3`,
      [b.id, JSON.stringify({ category: null, status: "active", systemId: null, requirements: reqs, guardrails: grds, bundles: [] }), BY]);
  }

  // 5. Count references that name nothing (left as they are).
  const have = new Set<string>();
  for (const kind of ["Requirement", "Guardrail"] as const) {
    for (const r of (await c.query<{ name: string; system_id: string | null }>(
      `SELECT name, system_id FROM ${TABLE[kind]} WHERE system_id IS NOT NULL`)).rows) have.add(`${kind}:${r.system_id}:${r.name}`);
  }
  for (const el of els) for (const kind of ["Requirement", "Guardrail"] as const) {
    for (const n of list(el.body[FIELD[kind]])) if (!have.has(`${kind}:${el.sys}:${n}`)) report.undefinedReferences++;
  }

  // Persist the rewritten elements, each as a new tagged version.
  for (const el of touched.values()) {
    const row = (await c.query<{ version: number; system_id: string | null; element_type: string; name: string }>(
      "UPDATE contour_element SET version = version + 1, updated_at = now() WHERE id = $1 RETURNING version, system_id, element_type, name", [el.id])).rows[0];
    const stext = recordSearchText(row.name, el.body);
    await c.query(
      "UPDATE contour_record SET body = $2::jsonb, search_text = $3, search_tsv = to_tsvector('english', $3) WHERE element_id = $1",
      [el.id, JSON.stringify(el.body), stext]);
    const rels = (await c.query<{ verb: string; to_element_id: string }>(
      "SELECT verb, to_element_id FROM contour_relationship WHERE from_element_id = $1 ORDER BY verb, to_element_id", [el.id])).rows
      .map((r) => ({ verb: r.verb, toElementId: r.to_element_id }));
    await c.query(
      `INSERT INTO contour_element_version
         (element_id, version, body, change_note, changed_by, authored_at, name, element_type, system_id, relationships, deleted)
       VALUES ($1, $2, $3::jsonb, $4, $5, now(), $6, $7, $8, $9::jsonb, false)`,
      [el.id, row.version, JSON.stringify(el.body), NOTE, BY, row.name, row.element_type, row.system_id, JSON.stringify(rels)]);
    report.elementsRewritten++;
  }

  // From here on every definition has exactly one home.
  for (const t of Object.values(TABLE)) {
    const name = `${t}_has_home`;
    await c.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
           ALTER TABLE ${t} ADD CONSTRAINT ${name} CHECK (num_nonnulls(system_id, bundle_id) = 1);
         END IF;
       END $$;`);
  }
  return report;
}
