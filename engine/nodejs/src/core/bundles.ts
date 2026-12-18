// Bundles (contour.md 3.6, Contour v0.7): a named set of Requirements and Guardrails, referenced as one
// through a `bundles` list on any element, and including other Bundles through its own `bundles`.
//
// A System Bundle groups its System's own definitions by name and may include its System's other
// Bundles and any global Bundle. A global Bundle lives outside every System, holds its members itself
// (definitions whose home is that Bundle) and includes only global Bundles. Bundle names are unique
// across the global library and every System's Bundles together, and a Bundle never includes itself,
// directly or through the Bundles it includes.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "./db.js";
import { InvalidDefinition, NameTaken, NotFound, StillReferenced } from "./errors.js";
import type { WriteOptions } from "./contour.js";
import { reachableBundles } from "./effective.js";
import {
  DEF_TABLE, appendDefinitionVersion, checkExpectedVersion, lockElementWrites, nextVersionFor, type DefKind,
} from "./service.js";

export interface BundleRow {
  id: string; name: string; system_id: string | null; category: string | null; description: string;
  status: string; version: number; created_at: Date; updated_at: Date; system_name?: string | null;
}
// A Bundle with what it holds, by name: its members (a System Bundle's own definitions, or a global
// Bundle's own members) and the Bundles it includes.
export interface BundleView extends BundleRow {
  requirements: string[]; guardrails: string[]; bundles: string[];
}

export interface StoreBundleRequest {
  id?: string | null;
  name: string;
  description?: string | null;
  category?: string | null;
  status?: string | null;
  // The home System. Omitted for a new Bundle: a global Bundle. Fixed once stored.
  systemId?: string | null;
  // A System Bundle's members, by name. Omitted: unchanged. (A global Bundle's members are stored
  // with the Bundle as their home — Store Requirement / Store Guardrail with bundleId.)
  requirements?: string[];
  guardrails?: string[];
  // The Bundles it includes, by name. Omitted: unchanged.
  bundles?: string[];
}

const STATUSES = new Set(["active", "deprecated"]);
const uniq = (xs: string[] | undefined) => [...new Set((xs ?? []).map((x) => String(x).trim()).filter(Boolean))];

async function viewsOf(c: PoolClient | null, rows: BundleRow[]): Promise<BundleView[]> {
  if (!rows.length) return [];
  const q = <T extends import("pg").QueryResultRow>(t: string, p: unknown[]) => (c ? c.query<T>(t, p) : query<T>(t, p));
  const ids = rows.map((r) => r.id);
  const members = (await q<{ bundle_id: string; kind: DefKind; name: string }>(
    `SELECT m.bundle_id, m.kind, COALESCE(r.name, g.name) AS name FROM contour_bundle_member m
     LEFT JOIN contour_requirement r ON m.kind = 'Requirement' AND r.id = m.definition_id
     LEFT JOIN contour_guardrail g ON m.kind = 'Guardrail' AND g.id = m.definition_id
     WHERE m.bundle_id = ANY($1::uuid[])`, [ids])).rows;
  const owned = (await q<{ bundle_id: string; kind: DefKind; name: string }>(
    `SELECT bundle_id, 'Requirement' AS kind, name FROM contour_requirement WHERE bundle_id = ANY($1::uuid[])
     UNION ALL SELECT bundle_id, 'Guardrail', name FROM contour_guardrail WHERE bundle_id = ANY($1::uuid[])`, [ids])).rows;
  const incs = (await q<{ bundle_id: string; name: string }>(
    `SELECT i.bundle_id, b.name FROM contour_bundle_include i JOIN contour_bundle b ON b.id = i.included_bundle_id
     WHERE i.bundle_id = ANY($1::uuid[])`, [ids])).rows;
  return rows.map((r) => {
    const mem = [...members, ...owned].filter((m) => m.bundle_id === r.id);
    return {
      ...r,
      requirements: mem.filter((m) => m.kind === "Requirement").map((m) => m.name).sort(),
      guardrails: mem.filter((m) => m.kind === "Guardrail").map((m) => m.name).sort(),
      bundles: incs.filter((i) => i.bundle_id === r.id).map((i) => i.name).sort(),
    };
  });
}

const BUNDLE_SELECT = `SELECT b.*, s.name AS system_name FROM contour_bundle b LEFT JOIN contour_element s ON s.id = b.system_id`;

export async function retrieveBundle(name: string): Promise<BundleView> {
  const row = (await query<BundleRow>(`${BUNDLE_SELECT} WHERE b.name = $1`, [name])).rows[0];
  if (!row) throw new NotFound(`No Bundle named '${name}'`);
  return (await viewsOf(null, [row]))[0];
}

// Find Bundles by free text; with systemId, that System's Bundles and the global ones.
export async function searchBundles(q: string, systemId?: string | null): Promise<BundleView[]> {
  const rows = (await query<BundleRow>(
    `${BUNDLE_SELECT} WHERE b.search_tsv @@ plainto_tsquery('english', $1)
       AND ($2::text IS NULL OR b.system_id::text = $2 OR b.system_id IS NULL)
     ORDER BY ts_rank(b.search_tsv, plainto_tsquery('english', $1)) DESC, b.name ASC`,
    [q || "", systemId ?? null])).rows;
  return viewsOf(null, rows);
}

// Resolve the Bundles a System can reach (its own and the global ones) by exact name, in a bounded
// number of queries. Names with no match are simply absent.
export async function resolveBundles(names: string[], systemId: string): Promise<BundleView[]> {
  const unique = uniq(names);
  if (!unique.length) return [];
  const rows = (await query<BundleRow>(
    `${BUNDLE_SELECT} WHERE b.name = ANY($1) AND (b.system_id::text = $2 OR b.system_id IS NULL) ORDER BY b.name`,
    [unique, systemId])).rows;
  return viewsOf(null, rows);
}

// Resolve Bundles asked for all: every Bundle the System reaches (its own and the global ones),
// referenced or not, in the same bounded number of queries.
export async function allBundles(systemId: string): Promise<BundleView[]> {
  const rows = (await query<BundleRow>(
    `${BUNDLE_SELECT} WHERE b.system_id::text = $1 OR b.system_id IS NULL ORDER BY b.name`, [systemId])).rows;
  return viewsOf(null, rows);
}

export async function storeBundle(req: StoreBundleRequest, opts: WriteOptions = {}): Promise<BundleView> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return storeBundleTx(c, req, opts);
  });
}

// Store Bundle inside an open transaction that holds the write lock.
export async function storeBundleTx(c: PoolClient, req: StoreBundleRequest, opts: WriteOptions = {}): Promise<BundleView> {
  const name = (req.name ?? "").trim();
  if (!name) throw new InvalidDefinition("A Bundle needs a name.");
  const byId = req.id ? (await c.query<BundleRow>("SELECT * FROM contour_bundle WHERE id = $1", [req.id])).rows[0] ?? null : null;
  checkExpectedVersion(opts.expectedVersion, byId?.version ?? 0);

  // The home: fixed once stored.
  let systemId: string | null;
  if (byId) {
    systemId = byId.system_id;
    if (req.systemId !== undefined && (req.systemId ?? null) !== null && String(req.systemId) !== systemId) {
      throw new InvalidDefinition("A Bundle's home cannot change.");
    }
  } else if (req.systemId) {
    const s = (await c.query<{ id: string }>(
      "SELECT id FROM contour_element WHERE id::text = $1 AND element_type = 'System'", [req.systemId])).rows[0];
    if (!s) throw new InvalidDefinition(`systemId ${req.systemId} does not name a stored System.`);
    systemId = s.id;
  } else {
    systemId = null;
  }

  const status = req.status ?? byId?.status ?? "active";
  if (!STATUSES.has(status)) throw new InvalidDefinition(`Unknown status '${status}' (active or deprecated).`);
  const category = req.category !== undefined ? (req.category?.trim() || null) : byId?.category ?? null;
  const description = req.description !== undefined ? (req.description ?? "") : byId?.description ?? "";

  // Bundle names are unique across the global library and every System's own Bundles together.
  const clash = (await c.query("SELECT 1 FROM contour_bundle WHERE name = $1 AND id <> $2",
    [name, byId?.id ?? "00000000-0000-0000-0000-000000000000"])).rowCount;
  if (clash) throw new NameTaken(`A Bundle named '${name}' already exists; Bundle names are unique across every System and the global library.`);

  const id = byId?.id ?? req.id ?? randomUUID();

  // Members (a System Bundle only).
  const resolveMembers = async (kind: DefKind, wanted: string[]): Promise<string[]> => {
    if (!wanted.length) return [];
    const rows = (await c.query<{ id: string; name: string }>(
      `SELECT id, name FROM ${DEF_TABLE[kind].table} WHERE system_id = $1 AND name = ANY($2)`, [systemId, wanted])).rows;
    const miss = wanted.filter((n) => !rows.some((r) => r.name === n));
    if (miss.length) throw new InvalidDefinition(`${kind} '${miss[0]}' is not a ${kind} of this System; a System Bundle holds only its own System's definitions.`);
    return rows.map((r) => r.id);
  };
  const wantReq = req.requirements === undefined ? null : uniq(req.requirements);
  const wantGrd = req.guardrails === undefined ? null : uniq(req.guardrails);
  if (systemId === null && ((wantReq?.length ?? 0) || (wantGrd?.length ?? 0))) {
    throw new InvalidDefinition("A global Bundle's members are stored with the Bundle as their home (Store Requirement / Store Guardrail with bundleId), not listed on it.");
  }
  const reqIds = wantReq ? await resolveMembers("Requirement", wantReq) : null;
  const grdIds = wantGrd ? await resolveMembers("Guardrail", wantGrd) : null;

  // Included Bundles: own System's or global (a System Bundle); global only (a global Bundle).
  let incIds: string[] | null = null;
  if (req.bundles !== undefined) {
    const wanted = uniq(req.bundles);
    const rows = wanted.length ? (await c.query<{ id: string; name: string; system_id: string | null }>(
      "SELECT id, name, system_id FROM contour_bundle WHERE name = ANY($1)", [wanted])).rows : [];
    for (const n of wanted) {
      const b = rows.find((r) => r.name === n);
      if (n === name) throw new InvalidDefinition(`Bundle '${name}' cannot include itself.`);
      if (!b) throw new InvalidDefinition(`Bundle '${n}' does not exist.`);
      if (systemId === null && b.system_id !== null) throw new InvalidDefinition(`A global Bundle includes only global Bundles; '${n}' belongs to a System.`);
      if (systemId !== null && b.system_id !== null && b.system_id !== systemId) throw new InvalidDefinition(`Bundle '${n}' belongs to another System and cannot be included here.`);
    }
    incIds = rows.map((r) => r.id);
    // No cycles: from each included Bundle, following the stored includes (with this Bundle's new
    // list in place of its stored one) must never come back to this Bundle.
    const all = (await c.query<{ bundle_id: string; included_bundle_id: string }>(
      "SELECT bundle_id, included_bundle_id FROM contour_bundle_include")).rows;
    const graph = new Map<string, string[]>();
    for (const r of all) if (r.bundle_id !== id) graph.set(r.bundle_id, [...(graph.get(r.bundle_id) ?? []), r.included_bundle_id]);
    graph.set(id, incIds);
    for (const i of incIds) {
      if (reachableBundles(graph, i).has(id)) throw new InvalidDefinition(`Bundle '${name}' would include itself through '${rows.find((r) => r.id === i)?.name}'.`);
    }
  }

  let row: BundleRow;
  if (byId) {
    row = (await c.query<BundleRow>(
      `UPDATE contour_bundle SET name = $2, description = $3, category = $4, status = $5, version = version + 1, updated_at = now()
       WHERE id = $1 RETURNING *`, [id, name, description, category, status])).rows[0];
  } else {
    const version = await nextVersionFor(c, "contour_definition_version", "definition_id", id);
    row = (await c.query<BundleRow>(
      `INSERT INTO contour_bundle (id, name, system_id, category, description, status, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [id, name, systemId, category, description, status, version])).rows[0];
  }
  await c.query("UPDATE contour_bundle SET search_tsv = to_tsvector('english', $2) WHERE id = $1", [id, `${name} ${description}`]);

  if (reqIds || grdIds) {
    // Replace only the kinds that were given.
    for (const [kind, ids] of [["Requirement", reqIds], ["Guardrail", grdIds]] as const) {
      if (!ids) continue;
      await c.query("DELETE FROM contour_bundle_member WHERE bundle_id = $1 AND kind = $2", [id, kind]);
      for (const d of ids) await c.query("INSERT INTO contour_bundle_member (bundle_id, kind, definition_id) VALUES ($1, $2, $3)", [id, kind, d]);
    }
  }
  if (incIds) {
    await c.query("DELETE FROM contour_bundle_include WHERE bundle_id = $1", [id]);
    for (const i of incIds) await c.query("INSERT INTO contour_bundle_include (bundle_id, included_bundle_id) VALUES ($1, $2)", [id, i]);
  }

  const view = (await viewsOf(c, [row]))[0];
  await appendDefinitionVersion(c, "Bundle", row, {
    ...opts,
    body: { category: view.category, status: view.status, systemId: view.system_id, requirements: view.requirements, guardrails: view.guardrails, bundles: view.bundles },
  });
  return view;
}

// Delete Bundle: refused while an element names it or another Bundle includes it. A global Bundle's
// members have no other home, so they go with it (each with a final version marked deleted).
export async function deleteBundle(name: string, opts: WriteOptions = {}): Promise<boolean> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return deleteBundleTx(c, name, opts);
  });
}

export async function deleteBundleTx(c: PoolClient, name: string, opts: WriteOptions = {}): Promise<boolean> {
  const b = (await c.query<BundleRow>("SELECT * FROM contour_bundle WHERE name = $1", [name])).rows[0];
  if (!b) return false;
  checkExpectedVersion(opts.expectedVersion, b.version);
  const named = await c.query(
    `SELECT 1 FROM contour_record WHERE jsonb_typeof(body -> 'bundles') = 'array' AND (body -> 'bundles') @> to_jsonb($1::text) LIMIT 1`, [name]);
  if (named.rowCount) throw new StillReferenced(`Bundle '${name}' is still named by an element.`);
  const included = await c.query("SELECT 1 FROM contour_bundle_include WHERE included_bundle_id = $1 LIMIT 1", [b.id]);
  if (included.rowCount) throw new StillReferenced(`Bundle '${name}' is still included by another Bundle.`);
  const view = (await viewsOf(c, [b]))[0];
  if (b.system_id === null) {
    for (const kind of ["Requirement", "Guardrail"] as const) {
      const t = DEF_TABLE[kind].table;
      const members = (await c.query<{ id: string; name: string; description: string; version: number; category: string | null; status: string }>(
        `SELECT id, name, description, version, category, status FROM ${t} WHERE bundle_id = $1`, [b.id])).rows;
      for (const m of members) {
        await appendDefinitionVersion(c, kind, { ...m, version: m.version + 1 }, { ...opts, deleted: true, body: { category: m.category, status: m.status } });
        await c.query(`DELETE FROM ${t} WHERE id = $1`, [m.id]);
      }
    }
  }
  await appendDefinitionVersion(c, "Bundle", { ...b, version: b.version + 1 }, {
    ...opts, deleted: true,
    body: { category: view.category, status: view.status, systemId: view.system_id, requirements: view.requirements, guardrails: view.guardrails, bundles: view.bundles },
  });
  await c.query("DELETE FROM contour_bundle WHERE id = $1", [b.id]);
  return true;
}
