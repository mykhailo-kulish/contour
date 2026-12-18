// The engine Functions as a service layer. Each export is one Function from
// contour-engine.yaml. Both Interfaces (Console Web UI, MCP Server) call these
// — one core for every actor.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, query, withTransaction } from "./db.js";
import { ElementType, scopeOf, type StoreElementRequest, type WriteOptions } from "./contour.js";
import {
  ElementRejected, InvalidDefinition, NameTaken, NoSuchRevision, NotFound, StillReferenced, VersionConflict,
} from "./errors.js";
import { reconcileReferences, findDependents } from "./references.js";
import { recordSearchText } from "./searchText.js";
import { validateElement } from "./validation.js";
import { diffBodies, diffElementMeta, type Change } from "./diff.js";

export interface ElementRow {
  id: string;
  name: string;
  version: number;
  system_id: string | null;
  element_type: string;
  created_at: Date;
  updated_at: Date;
}
export interface RelationshipRow {
  id: string;
  from_element_id: string;
  to_element_id: string;
  verb: string;
  // Both endpoints, summarized, so a reader can name and open them without another lookup.
  from_name: string;
  from_type: string;
  from_system_id: string | null;
  to_name: string;
  to_type: string;
  to_system_id: string | null;
}
export interface RecordRow {
  id: string;
  element_id: string;
  body: Record<string, unknown>;
}
export interface DefinitionRow {
  id: string;
  name: string;
  description: string;
  version: number;
  created_at: Date;
  updated_at: Date;
  // Contour v0.7: the one home (a System, or a global Bundle), a category and a status.
  system_id: string | null;
  bundle_id: string | null;
  category: string | null;
  status: string;
  system_name?: string | null;
  bundle_name?: string | null;
}

// ---------------------------------------------------------------------------
// Element Functions
// ---------------------------------------------------------------------------

// Every element write takes this transaction-scoped advisory lock first (Requirement: Concurrent
// Writes Never Deadlock). A Store Element heals dependents, and a dependent may sit in any System
// (a cross-System uses/consumes), so a write can lock rows anywhere in the model in an order no
// caller controls; two concurrent writes over overlapping neighbourhoods would then lock the same
// rows in opposite orders and deadlock. Serializing element writes on one key removes the cycle.
// The lock is released at COMMIT/ROLLBACK; reads never take it.
const ELEMENT_WRITE_LOCK = 0x436f6e74; // "Cont"

export async function lockElementWrites(c: PoolClient): Promise<void> {
  await c.query("SELECT pg_advisory_xact_lock($1)", [ELEMENT_WRITE_LOCK]);
}

// Stale Writes Are Refused: when the caller names the version it read, the stored item must still
// be at it (0 = "did not exist"). Checked under the write lock, before anything is written.
export function checkExpectedVersion(expected: number | null | undefined, current: number): void {
  if (expected != null && expected !== current) throw new VersionConflict(current);
}

// The version number a new element or definition starts at: 1, or — when the id was used before
// and deleted — one past its last recorded version, so its history continues instead of colliding.
export async function nextVersionFor(c: PoolClient, table: string, idColumn: string, id: string): Promise<number> {
  const r = await c.query<{ v: number }>(
    `SELECT COALESCE(MAX(version), 0)::int + 1 AS v FROM ${table} WHERE ${idColumn} = $1`, [id]);
  return r.rows[0].v;
}

// Append the version a write created (Every Version Carries Its Own Provenance, Version History Is
// Complete). Insert only — never ON CONFLICT: a clash means history would be rewritten, so it fails
// the write (Guardrail: History Is Append Only).
async function appendElementVersion(
  c: PoolClient,
  v: { id: string; version: number; name: string; elementType: string; systemId: string | null },
  body: Record<string, unknown>,
  relationships: { verb: string; toElementId: string }[],
  prov: { changeNote?: string | null; changedBy?: string | null; changeSetId?: string | null; deleted?: boolean },
): Promise<void> {
  const rels = [...relationships]
    .map((r) => ({ verb: r.verb, toElementId: r.toElementId }))
    .sort((a, b) => (a.verb === b.verb ? a.toElementId.localeCompare(b.toElementId) : a.verb.localeCompare(b.verb)));
  await c.query(
    `INSERT INTO contour_element_version
       (element_id, version, body, change_note, changed_by, authored_at,
        name, element_type, system_id, relationships, deleted, change_set_id)
     VALUES ($1, $2, $3::jsonb, $4, $5, now(), $6, $7, $8, $9::jsonb, $10, $11)`,
    [v.id, v.version, JSON.stringify(body), prov.changeNote ?? null, prov.changedBy ?? null,
      v.name, v.elementType, v.systemId, JSON.stringify(rels), prov.deleted ?? false, prov.changeSetId ?? null],
  );
}

export async function storeElement(req: StoreElementRequest): Promise<ElementRow> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return storeElementTx(c, req, new Set<string>());
  });
}

// One Store Element inside an existing transaction. `visited` carries the element ids already
// (re-)stored in this transaction so the dependent-healing pass below cannot loop (a target heals
// its dependents, and a dependent must never heal back to a target already stored this round).
export async function storeElementTx(
  c: PoolClient, req: StoreElementRequest, visited: Set<string>,
): Promise<ElementRow> {
    const existing = req.element.id
      ? (await c.query<ElementRow>("SELECT * FROM contour_element WHERE id = $1", [req.element.id])).rows[0] ?? null
      : null;
    checkExpectedVersion(req.expectedVersion, existing?.version ?? 0);
    // The id is fixed before anything else: a System is its own scope, so even a new System's
    // references resolve against it.
    const id = existing?.id ?? req.element.id ?? randomUUID();
    const element = { ...req.element, id, name: (req.element.name ?? "").trim() };
    const scopeId = scopeOf({ id, elementType: element.elementType, systemId: element.systemId });

    // Bring the record's references and the outgoing edges into agreement, both ways
    // (Ownership Relations Are Stored), then validate and persist that one merged element.
    const { record, relationships } = await reconcileReferences(c, { ...req, element }, scopeId);
    const merged: StoreElementRequest = { element, record, relationships };

    // Validation precedes persistence — nothing written if invalid.
    const violations = await validateElement(c, merged, scopeId);
    if (violations.length) throw new ElementRejected(violations);

    const systemId = element.elementType === ElementType.System ? null : element.systemId ?? null;
    let el: ElementRow;
    if (!existing) {
      const version = await nextVersionFor(c, "contour_element_version", "element_id", id);
      el = (await c.query<ElementRow>(
        `INSERT INTO contour_element (id, name, version, system_id, element_type)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [id, element.name, version, systemId, element.elementType],
      )).rows[0];
    } else {
      el = (await c.query<ElementRow>(
        `UPDATE contour_element
         SET name = $2, system_id = $3, element_type = $4, version = version + 1, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, element.name, systemId, element.elementType],
      )).rows[0];
    }

    const stext = recordSearchText(el.name, record);
    const existingRec = (await c.query("SELECT id FROM contour_record WHERE element_id = $1", [el.id])).rows[0];
    if (!existingRec) {
      await c.query(
        `INSERT INTO contour_record (id, element_id, body, search_text, search_tsv)
         VALUES ($1, $2, $3::jsonb, $4, to_tsvector('english', $4))`,
        [randomUUID(), el.id, JSON.stringify(record), stext],
      );
    } else {
      await c.query(
        `UPDATE contour_record
         SET body = $2::jsonb, search_text = $3, search_tsv = to_tsvector('english', $3)
         WHERE element_id = $1`,
        [el.id, JSON.stringify(record), stext],
      );
    }

    // Replace this element's outgoing edges with the reconciled set.
    await c.query("DELETE FROM contour_relationship WHERE from_element_id = $1", [el.id]);
    for (const rel of relationships) {
      await c.query(
        `INSERT INTO contour_relationship (id, from_element_id, to_element_id, verb)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), el.id, rel.toElementId, rel.verb],
      );
    }

    // Record History Is Kept: the version this write created, complete and with its own provenance.
    await appendElementVersion(
      c,
      { id: el.id, version: el.version, name: el.name, elementType: el.element_type, systemId: el.system_id },
      record, relationships, { changeNote: req.changeNote, changedBy: req.changedBy, changeSetId: req.changeSetId },
    );

    // Heal dependents (Ownership Relations Are Stored, both ways): an element stored *before* this
    // one may name it in a list field or a Function step, with no edge because this target did not
    // yet exist — and a store only ever reconciles the element being stored, never its dependents.
    // Now that this element exists, re-store each dependent unchanged so its own reconcile resolves
    // the reference into the edge it was missing. Only a dependent whose reconcile would actually
    // change something — a new edge, or a name added to its record — is re-stored (Requirement:
    // Healing Rewrites Only What Changes); one that already agrees is left at its version, with no
    // history snapshot. `visited` (this element included) bounds the pass: each dependent is
    // checked at most once per transaction, and a dependent never heals back to a target already
    // stored this round, so the cascade terminates.
    visited.add(el.id);
    // Healing can only be needed when this write could have made a reference to the element
    // resolvable: it is new, renamed or moved to another System. An update that keeps its name and
    // System leaves every relationship pointing at it in place (a store replaces only its own
    // outgoing edges), so no dependent is examined — the check would re-resolve every name in every
    // record that mentions this one, one query per name (Requirement: Healing Rewrites Only What
    // Changes).
    const mayHeal = !existing || existing.name !== el.name || existing.system_id !== el.system_id;
    const dependents = mayHeal ? await findDependents(c, { id: el.id, name: el.name, systemId: el.system_id }) : [];
    for (const depId of dependents) {
      if (visited.has(depId)) continue;
      const dep = await retrieveElementTx(c, depId);
      if (!dep) continue;
      const depReq: StoreElementRequest = {
        element: {
          id: dep.element.id, name: dep.element.name,
          elementType: dep.element.element_type as never, systemId: dep.element.system_id,
        },
        record: dep.record?.body ?? {},
        relationships: dep.relationships
          .filter((r) => r.from_element_id === dep.element.id)
          .map((r) => ({ verb: r.verb as never, toElementId: r.to_element_id })),
        // Cascaded Writes Name Their Change Set: a healed dependent is versioned with the note of the
        // write that caused it (and, once Change Sets exist, its Change Set).
        changeNote: req.changeNote ?? "Reference healed: target element became available",
        changedBy: req.changedBy ?? null,
        changeSetId: req.changeSetId ?? null,
      };
      if (!(await healChangesDependent(c, depReq))) {
        visited.add(depId);
        continue;
      }
      await storeElementTx(c, depReq, visited);
    }
    return el;
}

// Would re-storing this dependent change it? Runs the same reconcile Store Element runs (reads
// only) and compares the outcome with what is stored: a different outgoing edge set, or a record
// that reconcile extends with a name, means the dependent needs healing.
async function healChangesDependent(c: PoolClient, dep: StoreElementRequest): Promise<boolean> {
  const { element } = dep;
  const scopeId = scopeOf({ id: element.id!, elementType: element.elementType, systemId: element.systemId });
  const { record, relationships } = await reconcileReferences(c, dep, scopeId);
  const key = (r: { verb: string; toElementId: string }) => `${r.verb}:${r.toElementId}`;
  const stored = new Set((dep.relationships ?? []).map(key));
  const next = new Set(relationships.map(key));
  if (stored.size !== next.size || [...next].some((k) => !stored.has(k))) return true;
  return JSON.stringify(record) !== JSON.stringify(dep.record ?? {});
}

// Read one element (row, record body, outgoing relationships) on an existing transaction client —
// the dependent-healing pass's inputs, read inside the same transaction as the write.
async function retrieveElementTx(c: PoolClient, id: string): Promise<{
  element: ElementRow;
  record: { body: Record<string, unknown> } | null;
  relationships: { from_element_id: string; to_element_id: string; verb: string }[];
} | null> {
  const element = (await c.query<ElementRow>("SELECT * FROM contour_element WHERE id = $1", [id])).rows[0];
  if (!element) return null;
  const record = (await c.query<{ body: Record<string, unknown> }>(
    "SELECT body FROM contour_record WHERE element_id = $1", [id])).rows[0] ?? null;
  const relationships = (await c.query<{ from_element_id: string; to_element_id: string; verb: string }>(
    "SELECT from_element_id, to_element_id, verb FROM contour_relationship WHERE from_element_id = $1", [id])).rows;
  return { element, record, relationships };
}

const RELATIONSHIP_SELECT = `
  SELECT r.id, r.from_element_id, r.to_element_id, r.verb,
         f.name AS from_name, f.element_type AS from_type, f.system_id AS from_system_id,
         t.name AS to_name,   t.element_type AS to_type,   t.system_id AS to_system_id
  FROM contour_relationship r
  JOIN contour_element f ON f.id = r.from_element_id
  JOIN contour_element t ON t.id = r.to_element_id`;

export async function retrieveElement(elementId: string, version?: number | null): Promise<{
  element: ElementRow;
  record: RecordRow | null;
  relationships: RelationshipRow[];
}> {
  if (version != null) return retrieveElementAt(elementId, version);
  const el = (await query<ElementRow>("SELECT * FROM contour_element WHERE id::text = $1", [elementId])).rows[0];
  if (!el) throw new NotFound(`No element has id ${elementId}`);
  const record = (await query<RecordRow>("SELECT * FROM contour_record WHERE element_id = $1", [el.id])).rows[0] ?? null;
  const relationships = (await query<RelationshipRow>(
    `${RELATIONSHIP_SELECT} WHERE r.from_element_id = $1 OR r.to_element_id = $1 ORDER BY r.verb, t.name, f.name`,
    [el.id],
  )).rows;
  return { element: el, record, relationships };
}

// One recorded version of an element (Contour Element Version row).
export interface VersionRow {
  element_id: string;
  version: number;
  body: Record<string, unknown>;
  name: string | null;
  element_type: string | null;
  system_id: string | null;
  relationships: { verb: string; toElementId: string }[] | null;
  deleted: boolean;
  change_note: string | null;
  changed_by: string | null;
  authored_at: Date | null;
  created_at: Date;
}

// Summary (name, type, System) of a set of element ids — the live element when it exists, otherwise
// the latest version that recorded it — so a past version's relationships and a removed element can
// still be named. One query for the live ones, one for the rest.
export async function summarize(ids: string[]): Promise<Map<string, { name: string; elementType: string; systemId: string | null }>> {
  const out = new Map<string, { name: string; elementType: string; systemId: string | null }>();
  const uniq = [...new Set(ids)];
  if (!uniq.length) return out;
  for (const e of (await query<ElementRow>(
    "SELECT id, name, element_type, system_id FROM contour_element WHERE id = ANY($1::uuid[])", [uniq])).rows) {
    out.set(e.id, { name: e.name, elementType: e.element_type, systemId: e.system_id });
  }
  const rest = uniq.filter((i) => !out.has(i));
  if (rest.length) {
    for (const v of (await query<{ element_id: string; name: string; element_type: string; system_id: string | null }>(
      `SELECT DISTINCT ON (element_id) element_id, name, element_type, system_id
       FROM contour_element_version WHERE element_id = ANY($1::uuid[]) AND name IS NOT NULL
       ORDER BY element_id, version DESC`, [rest])).rows) {
      out.set(v.element_id, { name: v.name, elementType: v.element_type, systemId: v.system_id });
    }
  }
  return out;
}

// The recorded versions of an element (any id it ever had), or NotFound when it never existed.
async function versionsOf(elementId: string): Promise<{ live: ElementRow | null; latest: number }> {
  const live = (await query<ElementRow>("SELECT * FROM contour_element WHERE id::text = $1", [elementId])).rows[0] ?? null;
  const max = (await query<{ v: number | null }>(
    "SELECT MAX(version)::int AS v FROM contour_element_version WHERE element_id::text = $1", [elementId])).rows[0].v;
  if (!live && max == null) throw new NotFound(`No element has id ${elementId}`);
  return { live, latest: max ?? live!.version };
}

async function versionRow(elementId: string, version: number): Promise<VersionRow> {
  const row = (await query<VersionRow>(
    "SELECT * FROM contour_element_version WHERE element_id::text = $1 AND version = $2", [elementId, version])).rows[0];
  if (!row) throw new NoSuchRevision(`Element ${elementId} has no version ${version}`);
  return row;
}

// Retrieve Element at a version: the element as it was, from Contour Element Version — its body,
// and its outgoing relationships when that version recorded them. A version written before
// versions were complete has no name/type/System of its own; the element's current (or last
// known) ones stand in, since an element's id never changes type.
async function retrieveElementAt(elementId: string, version: number): Promise<{
  element: ElementRow; record: RecordRow | null; relationships: RelationshipRow[];
}> {
  const { live } = await versionsOf(elementId);
  const row = await versionRow(elementId, version);
  const rels = row.relationships ?? [];
  const names = await summarize([row.element_id, ...rels.map((r) => r.toElementId)]);
  const self = names.get(row.element_id);
  const element: ElementRow = {
    id: row.element_id,
    name: row.name ?? self?.name ?? "",
    version: row.version,
    system_id: row.name != null ? row.system_id : (self?.systemId ?? null),
    element_type: row.element_type ?? self?.elementType ?? "",
    created_at: live?.created_at ?? row.created_at,
    updated_at: row.authored_at ?? row.created_at,
  };
  return {
    element,
    record: { id: "", element_id: row.element_id, body: row.body },
    relationships: rels.map((r) => {
      const t = names.get(r.toElementId);
      return {
        id: "", from_element_id: row.element_id, to_element_id: r.toElementId, verb: r.verb,
        from_name: element.name, from_type: element.element_type, from_system_id: element.system_id,
        to_name: t?.name ?? "", to_type: t?.elementType ?? "", to_system_id: t?.systemId ?? null,
      };
    }),
  };
}

// Retrieve Elements: the batch form of Retrieve Element — the full records
// (element, record body, immediate relationships) of a set of ids in a bounded
// number of queries (elements, records, relationships each read with
// id = ANY(ids)), never one round-trip per element (Requirement: Elements Load
// In Bounded Queries). An id with no element is simply absent from the result;
// an empty id set returns nothing without querying. Read-only.
export async function retrieveElements(ids: string[]): Promise<{
  element: ElementRow;
  record: RecordRow | null;
  relationships: RelationshipRow[];
}[]> {
  const unique = [...new Set((ids || []).filter((x) => typeof x === "string" && x.length))];
  if (!unique.length) return [];
  const elements = (await query<ElementRow>("SELECT * FROM contour_element WHERE id = ANY($1)", [unique])).rows;
  if (!elements.length) return [];
  const foundIds = elements.map((e) => e.id);
  const records = (await query<RecordRow>("SELECT * FROM contour_record WHERE element_id = ANY($1)", [foundIds])).rows;
  const recordByEl = new Map(records.map((r) => [r.element_id, r]));
  const rels = (await query<RelationshipRow>(
    `${RELATIONSHIP_SELECT} WHERE r.from_element_id = ANY($1) OR r.to_element_id = ANY($1) ORDER BY r.verb, t.name, f.name`,
    [foundIds],
  )).rows;
  const idSet = new Set(foundIds);
  const relsByEl = new Map<string, RelationshipRow[]>();
  const push = (key: string, r: RelationshipRow) => {
    const list = relsByEl.get(key);
    if (list) list.push(r); else relsByEl.set(key, [r]);
  };
  for (const r of rels) {
    if (idSet.has(r.from_element_id)) push(r.from_element_id, r);
    if (r.to_element_id !== r.from_element_id && idSet.has(r.to_element_id)) push(r.to_element_id, r);
  }
  return elements.map((el) => ({
    element: el,
    record: recordByEl.get(el.id) ?? null,
    relationships: relsByEl.get(el.id) ?? [],
  }));
}

// Retrieve System Scope: a light, batch index of one System's scope — the System itself included
// (scopeOf a System is the System) — for a caller building the System's navigation tree. Returns,
// per element, only the summary (id, name, elementType) and the record's name-reference lists the
// tree nests by (uses, performs, requirements, guardrails) — no full body, no relationships. Bounded: two
// queries (elements, then their records) however many elements the System holds, never one per
// element (Requirement: Scope Retrieval Is Bounded). Read-only.
export interface ScopeEntry {
  id: string;
  name: string;
  elementType: string;
  uses: string[];
  performs: string[];
  requirements: string[];
  guardrails: string[];
  bundles: string[];
}

// A record-body field normalized to a list of names. The tree's reference lists may be stored as
// a string, an array, or (an Interface's exposes) an object keyed by name — mirror the UI's own
// normalization so the engine and the client agree on what resolves.
export function nameList(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return [v];
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>);
  return [];
}

export async function retrieveSystemScope(systemId: string): Promise<{
  system: { id: string; name: string; elementType: string };
  elements: ScopeEntry[];
}> {
  // The System anchors the scope. A System's system_id is null, so COALESCE(system_id, id) folds
  // the System row into its own scope alongside everything whose system_id is this System.
  const sys = (await query<ElementRow>(
    "SELECT * FROM contour_element WHERE id::text = $1 AND element_type = $2",
    [systemId, ElementType.System],
  )).rows[0];
  if (!sys) throw new NotFound(`No System has id ${systemId}`);

  // Query 1: every element in the scope (the System included). One query, no per-element fetch.
  const elements = (await query<ElementRow>(
    "SELECT id, name, element_type FROM contour_element WHERE COALESCE(system_id, id) = $1 ORDER BY element_type, name",
    [sys.id],
  )).rows;
  const ids = elements.map((e) => e.id);

  // Query 2: the record body of every one of those elements, at once — just the reference fields.
  const bodies = ids.length
    ? (await query<{ element_id: string; body: Record<string, unknown> }>(
        "SELECT element_id, body FROM contour_record WHERE element_id = ANY($1)",
        [ids],
      )).rows
    : [];
  const bodyByEl = new Map(bodies.map((r) => [r.element_id, r.body ?? {}]));

  return {
    system: { id: sys.id, name: sys.name, elementType: sys.element_type },
    elements: elements.map((e) => {
      const body = bodyByEl.get(e.id) ?? {};
      return {
        id: e.id,
        name: e.name,
        elementType: e.element_type,
        uses: nameList(body.uses),
        performs: nameList(body.performs),
        requirements: nameList(body.requirements),
        guardrails: nameList(body.guardrails),
        bundles: nameList(body.bundles),
      };
    }),
  };
}

// List an element's versions, newest first. Every version — the current one included, and a final
// deleted one when the element was removed — is a row in contour_element_version carrying the
// provenance of the write that created it (Every Version Carries Its Own Provenance). Read-only.
export interface ElementVersionRow {
  version: number;
  name: string | null;
  current: boolean;
  deleted: boolean;
  changeNote: string | null;
  changedBy: string | null;
  changeSetId: string | null;
  changeSetTitle: string | null;
  // When this version came into being; null for an early version whose time was never recorded.
  createdAt: Date | null;
}

export async function listElementVersions(elementId: string): Promise<ElementVersionRow[]> {
  const el = (await query<ElementRow>("SELECT * FROM contour_element WHERE id::text = $1", [elementId])).rows[0];
  const rows = (await query<{
    version: number; name: string | null; deleted: boolean; change_note: string | null; changed_by: string | null;
    change_set_id: string | null; change_set_title: string | null; authored_at: Date | null;
  }>(
    `SELECT v.version, v.name, v.deleted, v.change_note, v.changed_by, v.change_set_id, cs.title AS change_set_title,
            v.authored_at
     FROM contour_element_version v LEFT JOIN contour_change_set cs ON cs.id = v.change_set_id
     WHERE v.element_id::text = $1 ORDER BY v.version DESC`,
    [elementId],
  )).rows;
  if (!el && rows.length === 0) throw new NotFound(`No element has id ${elementId}`);
  return rows.map((s) => ({
    version: s.version, name: s.name, current: !!el && s.version === el.version, deleted: s.deleted,
    changeNote: s.change_note, changedBy: s.changed_by, changeSetId: s.change_set_id,
    changeSetTitle: s.change_set_title, createdAt: s.authored_at,
  }));
}

// Delete Element. Before anything is removed, a final version marked deleted is appended carrying
// the last body, name, type, System and outgoing relationships, so the element's history outlives
// it (Deleted Elements Keep Their History; History Is Append Only). Returns false when absent.
export async function deleteElement(elementId: string, opts: WriteOptions = {}): Promise<boolean> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return deleteElementTx(c, elementId, opts);
  });
}

// Delete Element inside an open transaction that already holds the element write lock.
export async function deleteElementTx(c: PoolClient, elementId: string, opts: WriteOptions = {}): Promise<boolean> {
  {
    const el = (await c.query<ElementRow>("SELECT * FROM contour_element WHERE id::text = $1", [elementId])).rows[0];
    if (!el) return false;
    checkExpectedVersion(opts.expectedVersion, el.version);
    const body = (await c.query<{ body: Record<string, unknown> }>(
      "SELECT body FROM contour_record WHERE element_id = $1", [el.id])).rows[0]?.body ?? {};
    const rels = (await c.query<{ verb: string; to_element_id: string }>(
      "SELECT verb, to_element_id FROM contour_relationship WHERE from_element_id = $1", [el.id])).rows;
    await appendElementVersion(
      c,
      { id: el.id, version: el.version + 1, name: el.name, elementType: el.element_type, systemId: el.system_id },
      body, rels.map((r) => ({ verb: r.verb, toElementId: r.to_element_id })),
      { changeNote: opts.changeNote, changedBy: opts.changedBy, changeSetId: opts.changeSetId, deleted: true },
    );
    await c.query(
      "DELETE FROM contour_relationship WHERE from_element_id = $1 OR to_element_id = $1",
      [el.id],
    );
    await c.query("DELETE FROM contour_record WHERE element_id = $1", [el.id]);
    await c.query("DELETE FROM contour_element WHERE id = $1", [el.id]);
    return true;
  }
}

// Diff Element: compare two stored revisions of one element — a System included, since a System is
// itself an element with its own record — and return a typed, field-keyed delta with the from/to
// bodies alongside (Requirements: Record History Is Kept, Delta Is Typed And Field Keyed, Delta
// States Code Implications). Read-only.
export interface DiffElementResult {
  element: { id: string; name: string; elementType: string; systemId: string | null };
  from: number;
  to: number;
  fromBody: Record<string, unknown>;
  toBody: Record<string, unknown>;
  changes: Change[];
}

export async function diffElement(
  elementId: string, fromVersion?: number | null, toVersion?: number | null,
): Promise<DiffElementResult> {
  // Both sides come from Contour Element Version, where every version — the current one and a
  // removed element's final one included — is kept. Omitted: to = the latest, from = the one before.
  const { live, latest } = await versionsOf(elementId);
  const to = toVersion ?? latest;
  const from = fromVersion ?? to - 1;
  const [a, b] = [await versionRow(elementId, from), await versionRow(elementId, to)];
  const rels = (r: VersionRow) => r.relationships ?? [];
  const names = await summarize([a.element_id, ...rels(a).map((r) => r.toElementId), ...rels(b).map((r) => r.toElementId)]);
  const self = names.get(a.element_id);
  const elementType = b.element_type ?? a.element_type ?? self?.elementType ?? "";

  const changes = diffBodies(elementType, a.body, b.body);
  changes.push(...diffElementMeta(
    { name: a.name, elementType: a.element_type, systemId: a.system_id, relationships: a.relationships, deleted: a.deleted },
    { name: b.name, elementType: b.element_type, systemId: b.system_id, relationships: b.relationships, deleted: b.deleted },
    (id) => names.get(id)?.name ?? id,
  ));
  return {
    element: {
      id: a.element_id,
      name: live?.name ?? b.name ?? a.name ?? self?.name ?? "",
      elementType,
      systemId: live ? live.system_id : (b.name != null ? b.system_id : self?.systemId ?? null),
    },
    from,
    to,
    fromBody: a.body,
    toBody: b.body,
    changes,
  };
}

// ---------------------------------------------------------------------------
// Requirement / Guardrail Functions
// ---------------------------------------------------------------------------
// Contour v0.7 (contour.md 3.6): a definition has exactly one home — a System, or a global Bundle —
// and its name is unique within that home. A definition is therefore addressed by its home and name,
// never by name alone.
export type VersionedKind = "Requirement" | "Guardrail" | "Bundle";

export interface Home { systemId?: string | null; bundleId?: string | null }
export interface DefinitionWrite extends WriteOptions {
  // Required when the definition is new; fixed afterwards.
  home?: Home;
  category?: string | null;
  status?: string | null;
}

const DEFINITION_STATUSES = new Set(["active", "deprecated"]);

// Append the version a definition (or Bundle) write created — or, on delete, a final version marked
// deleted (Every Version Carries Its Own Provenance, Deleted Elements Keep Their History). Insert only.
export async function appendDefinitionVersion(
  c: PoolClient, kind: VersionedKind,
  d: { id: string; version: number; name: string; description: string },
  prov: WriteOptions & { deleted?: boolean; body?: Record<string, unknown> | null },
): Promise<void> {
  await c.query(
    `INSERT INTO contour_definition_version
       (definition_id, kind, version, description, change_note, changed_by, authored_at, name, deleted, change_set_id, body)
     VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10::jsonb)`,
    [d.id, kind, d.version, d.description, prov.changeNote ?? null, prov.changedBy ?? null, d.name,
      prov.deleted ?? false, prov.changeSetId ?? null, prov.body ? JSON.stringify(prov.body) : null],
  );
}

// The home a new definition is written to: exactly one of a System or a global Bundle.
async function resolveHome(c: PoolClient, home: Home | undefined): Promise<{ systemId: string | null; bundleId: string | null }> {
  const sys = home?.systemId ?? null;
  const bun = home?.bundleId ?? null;
  if ((sys === null) === (bun === null)) {
    throw new InvalidDefinition("A definition has exactly one home: a System (systemId) or a global Bundle (bundleId).");
  }
  if (sys !== null) {
    const r = (await c.query<{ id: string }>(
      "SELECT id FROM contour_element WHERE id::text = $1 AND element_type = $2", [sys, ElementType.System])).rows[0];
    if (!r) throw new InvalidDefinition(`systemId ${sys} does not name a stored System.`);
    return { systemId: r.id, bundleId: null };
  }
  const b = (await c.query<{ id: string; system_id: string | null }>(
    "SELECT id, system_id FROM contour_bundle WHERE id::text = $1", [bun])).rows[0];
  if (!b) throw new InvalidDefinition(`bundleId ${bun} does not name a stored Bundle.`);
  if (b.system_id !== null) {
    throw new InvalidDefinition("Only a global Bundle holds members of its own; a System Bundle groups its System's definitions by name.");
  }
  return { systemId: null, bundleId: b.id };
}

const homeWhere = (h: { systemId: string | null; bundleId: string | null }, firstParam: number) =>
  h.systemId ? { sql: `system_id = $${firstParam}`, arg: h.systemId } : { sql: `bundle_id = $${firstParam}`, arg: h.bundleId };

// Store Requirement / Store Guardrail. Runs under the engine-wide write lock, so it serializes with
// element writes and deletes (Concurrent Writes Never Deadlock) — which also closes the race where
// a definition was deleted between its "still referenced?" check and a concurrent reference.
async function storeDefinition(
  table: string, kind: DefKind, defId: string | null, name: string, description: string,
  opts: DefinitionWrite = {},
): Promise<DefinitionRow> {
  if (!name?.trim() || !description?.trim()) {
    throw new InvalidDefinition();
  }
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return storeDefinitionTx(c, table, kind, defId, name, description, opts);
  });
}

// Store Requirement / Store Guardrail inside an open transaction that holds the write lock.
export async function storeDefinitionTx(
  c: PoolClient, table: string, kind: DefKind, defId: string | null, name: string,
  description: string, opts: DefinitionWrite = {},
): Promise<DefinitionRow> {
  if (!name?.trim() || !description?.trim()) throw new InvalidDefinition();
  name = name.trim();
  const byId = defId ? (await c.query<DefinitionRow>(`SELECT * FROM ${table} WHERE id = $1`, [defId])).rows[0] ?? null : null;
  checkExpectedVersion(opts.expectedVersion, byId?.version ?? 0);

  let home: { systemId: string | null; bundleId: string | null };
  if (byId) {
    home = { systemId: byId.system_id, bundleId: byId.bundle_id };
    if (opts.home && (opts.home.systemId || opts.home.bundleId)) {
      const asked = await resolveHome(c, opts.home);
      if (asked.systemId !== home.systemId || asked.bundleId !== home.bundleId) {
        throw new InvalidDefinition("A definition's home cannot change; store a new definition in the other home.");
      }
    }
  } else {
    home = await resolveHome(c, opts.home);
  }
  const status = opts.status ?? byId?.status ?? "active";
  if (!DEFINITION_STATUSES.has(status)) throw new InvalidDefinition(`Unknown status '${status}' (active or deprecated).`);
  const category = opts.category !== undefined ? (opts.category?.trim() || null) : byId?.category ?? null;

  const w = homeWhere(home, 2);
  const clash = (await c.query<DefinitionRow>(
    `SELECT * FROM ${table} WHERE name = $1 AND ${w.sql} AND id <> $3`,
    [name, w.arg, byId?.id ?? "00000000-0000-0000-0000-000000000000"])).rows[0];
  if (clash) throw new NameTaken(`Another ${kind} of this home already has the name '${name}'.`);

  let obj: DefinitionRow;
  if (byId) {
    obj = (await c.query<DefinitionRow>(
      `UPDATE ${table} SET name = $2, description = $3, category = $4, status = $5, version = version + 1, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [byId.id, name, description, category, status],
    )).rows[0];
  } else {
    const id = defId || randomUUID();
    const version = await nextVersionFor(c, "contour_definition_version", "definition_id", id);
    obj = (await c.query<DefinitionRow>(
      `INSERT INTO ${table} (id, name, description, version, system_id, bundle_id, category, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, name, description, version, home.systemId, home.bundleId, category, status],
    )).rows[0];
  }
  await c.query(
    `UPDATE ${table} SET search_tsv = to_tsvector('english', $2) WHERE id = $1`,
    [obj.id, `${name} ${description}`],
  );
  // Record History Is Kept: the version this write created, with its own provenance.
  await appendDefinitionVersion(c, kind, obj, { ...opts, body: { category: obj.category, status: obj.status } });
  return obj;
}

export const storeRequirement = (id: string | null, name: string, description: string, opts?: DefinitionWrite) =>
  storeDefinition("contour_requirement", "Requirement", id, name, description, opts);
export const storeGuardrail = (id: string | null, name: string, description: string, opts?: DefinitionWrite) =>
  storeDefinition("contour_guardrail", "Guardrail", id, name, description, opts);

const DEFINITION_SELECT = (table: string) => `
  SELECT d.*, s.name AS system_name, b.name AS bundle_name FROM ${table} d
  LEFT JOIN contour_element s ON s.id = d.system_id
  LEFT JOIN contour_bundle b ON b.id = d.bundle_id`;

// One definition by name within its home. Without a home the name must be unambiguous.
async function retrieveDefinition(table: string, name: string, home?: Home): Promise<DefinitionRow> {
  const conds = ["d.name = $1"];
  const args: unknown[] = [name];
  if (home?.systemId) { args.push(home.systemId); conds.push(`d.system_id::text = $${args.length}`); }
  if (home?.bundleId) { args.push(home.bundleId); conds.push(`d.bundle_id::text = $${args.length}`); }
  const rows = (await query<DefinitionRow>(`${DEFINITION_SELECT(table)} WHERE ${conds.join(" AND ")} LIMIT 2`, args)).rows;
  if (!rows.length) throw new NotFound(`No definition named '${name}'`);
  if (rows.length > 1) throw new InvalidDefinition(`'${name}' exists in more than one home; name the System (systemId) or global Bundle (bundleId).`);
  return rows[0];
}
export const retrieveRequirement = (name: string, home?: Home) => retrieveDefinition("contour_requirement", name, home);
export const retrieveGuardrail = (name: string, home?: Home) => retrieveDefinition("contour_guardrail", name, home);

// Is a System's own definition still named by an element of that System, or a member of a Bundle?
// (A global Bundle's member is held by its Bundle; nothing references it by name.)
async function isReferenced(c: PoolClient, kind: DefKind, d: DefinitionRow): Promise<boolean> {
  if (!d.system_id) return false;
  const field = DEF_TABLE[kind].field;
  const r = await c.query(
    `SELECT 1 FROM contour_record r JOIN contour_element e ON e.id = r.element_id
     WHERE COALESCE(e.system_id, e.id) = $1 AND jsonb_typeof(r.body -> $2) = 'array' AND (r.body -> $2) @> to_jsonb($3::text)
     UNION ALL
     SELECT 1 FROM contour_bundle_member WHERE kind = $4 AND definition_id = $5 LIMIT 1`,
    [d.system_id, field, d.name, kind, d.id],
  );
  return r.rowCount! > 0;
}

// Delete Requirement / Delete Guardrail: refused while referenced; otherwise a final version marked
// deleted is appended before the row goes, so the definition's history outlives it.
async function deleteDefinition(kind: DefKind, name: string, home: Home | undefined, opts: WriteOptions = {}): Promise<boolean> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    return deleteDefinitionTx(c, kind, name, home, opts);
  });
}

// Delete Requirement / Delete Guardrail inside an open transaction that holds the write lock.
export async function deleteDefinitionTx(
  c: PoolClient, kind: DefKind, name: string, home: Home | undefined, opts: WriteOptions = {},
): Promise<boolean> {
  const table = DEF_TABLE[kind].table;
  const conds = ["name = $1"];
  const args: unknown[] = [name];
  if (home?.systemId) { args.push(home.systemId); conds.push(`system_id::text = $${args.length}`); }
  if (home?.bundleId) { args.push(home.bundleId); conds.push(`bundle_id::text = $${args.length}`); }
  const rows = (await c.query<DefinitionRow>(`SELECT * FROM ${table} WHERE ${conds.join(" AND ")} LIMIT 2`, args)).rows;
  if (!rows.length) return false;
  if (rows.length > 1) throw new InvalidDefinition(`'${name}' exists in more than one home; name the System (systemId) or global Bundle (bundleId).`);
  const obj = rows[0];
  checkExpectedVersion(opts.expectedVersion, obj.version);
  if (await isReferenced(c, kind, obj)) throw new StillReferenced(`'${name}' is still referenced.`);
  await appendDefinitionVersion(c, kind, { ...obj, version: obj.version + 1 }, { ...opts, deleted: true, body: { category: obj.category, status: obj.status } });
  await c.query(`DELETE FROM ${table} WHERE id = $1`, [obj.id]);
  return true;
}
export const deleteRequirement = (name: string, home?: Home, opts?: WriteOptions) => deleteDefinition("Requirement", name, home, opts);
export const deleteGuardrail = (name: string, home?: Home, opts?: WriteOptions) => deleteDefinition("Guardrail", name, home, opts);

// The elements that reference a System's own definition by name, and the Bundles that hold it.
// Read-only; used by the View Requirement / View Guardrail screens to show "referenced by".
async function definitionReferences(
  kind: DefKind, name: string, home: Home,
): Promise<{ id: string; name: string; elementType: string; systemId: string | null }[]> {
  if (!home.systemId) return [];
  const field = DEF_TABLE[kind].field;
  const rows = (await query<{ id: string; name: string; element_type: string; system_id: string | null }>(
    `SELECT e.id, e.name, e.element_type, e.system_id
     FROM contour_record r JOIN contour_element e ON e.id = r.element_id
     WHERE COALESCE(e.system_id, e.id)::text = $1 AND jsonb_typeof(r.body -> $2) = 'array' AND (r.body -> $2) @> to_jsonb($3::text)
     ORDER BY e.element_type ASC, e.name ASC`,
    [home.systemId, field, name],
  )).rows;
  return rows.map((e) => ({ id: e.id, name: e.name, elementType: e.element_type, systemId: e.system_id }));
}
export const requirementReferences = (name: string, home: Home) => definitionReferences("Requirement", name, home);
export const guardrailReferences = (name: string, home: Home) => definitionReferences("Guardrail", name, home);

// ---------------------------------------------------------------------------
// Definition history (List Definition Versions, Diff Definition)
// ---------------------------------------------------------------------------
export type DefKind = "Requirement" | "Guardrail";
export const DEF_TABLE: Record<DefKind, { table: string; field: "requirements" | "guardrails" }> = {
  Requirement: { table: "contour_requirement", field: "requirements" },
  Guardrail: { table: "contour_guardrail", field: "guardrails" },
};
export function defKind(kind: string): VersionedKind {
  if (kind === "Requirement" || kind === "Guardrail" || kind === "Bundle") return kind;
  throw new NotFound(`No definition kind '${kind}'`);
}
const LIVE_TABLE: Record<VersionedKind, string> = {
  Requirement: "contour_requirement", Guardrail: "contour_guardrail", Bundle: "contour_bundle",
};

// The definition id a name refers to: the live definition in the given home (or, with no home, the
// only one), or — when it was removed or renamed away — the one whose most recent version carried the name.
async function definitionIdByName(kind: VersionedKind, name: string, home?: Home): Promise<string> {
  const conds = ["name = $1"];
  const args: unknown[] = [name];
  if (kind !== "Bundle") {
    if (home?.systemId) { args.push(home.systemId); conds.push(`system_id::text = $${args.length}`); }
    if (home?.bundleId) { args.push(home.bundleId); conds.push(`bundle_id::text = $${args.length}`); }
  }
  const live = (await query<{ id: string }>(`SELECT id FROM ${LIVE_TABLE[kind]} WHERE ${conds.join(" AND ")} LIMIT 2`, args)).rows;
  if (live.length === 1) return live[0].id;
  if (live.length > 1) throw new InvalidDefinition(`'${name}' exists in more than one home; name the System (systemId) or global Bundle (bundleId).`);
  const past = (await query<{ definition_id: string }>(
    `SELECT definition_id FROM contour_definition_version WHERE kind = $1 AND name = $2
     ORDER BY authored_at DESC NULLS LAST, version DESC LIMIT 1`, [kind, name])).rows[0];
  if (!past) throw new NotFound(`No ${kind} named '${name}', and none ever was`);
  return past.definition_id;
}

export interface DefinitionVersionRow {
  version: number;
  name: string | null;
  description: string;
  current: boolean;
  deleted: boolean;
  changeNote: string | null;
  changedBy: string | null;
  changeSetId: string | null;
  createdAt: Date | null;
}

export async function listDefinitionVersions(kind: string, name: string, home?: Home): Promise<DefinitionVersionRow[]> {
  const k = defKind(kind);
  const id = await definitionIdByName(k, name, home);
  const live = (await query<{ version: number }>(`SELECT version FROM ${LIVE_TABLE[k]} WHERE id = $1`, [id])).rows[0];
  const rows = (await query<{
    version: number; name: string | null; description: string; deleted: boolean; change_note: string | null;
    changed_by: string | null; change_set_id: string | null; authored_at: Date | null;
  }>(
    `SELECT version, name, description, deleted, change_note, changed_by, change_set_id, authored_at
     FROM contour_definition_version WHERE definition_id = $1 ORDER BY version DESC`, [id])).rows;
  if (!rows.length) throw new NotFound(`No ${k} named '${name}' has recorded versions`);
  return rows.map((r) => ({
    version: r.version, name: r.name, description: r.description, current: !!live && live.version === r.version,
    deleted: r.deleted, changeNote: r.change_note, changedBy: r.changed_by, changeSetId: r.change_set_id,
    createdAt: r.authored_at,
  }));
}

export interface ImpactEntry { id: string; name: string; elementType: string; systemId: string | null; systemName: string }

// Every element, in every System, that a definition or Bundle binds through a name (Definition
// Change Shows Its Impact). Their records did not change, but what they answer to did. Read-only.
//   - a System's own definition: the elements of that System that name it, and — through the System
//     Bundles that hold it — the elements naming those Bundles;
//   - a global Bundle's member: the elements naming its Bundle or any Bundle that includes it, in any System;
//   - a Bundle: the elements naming it or any Bundle that includes it.
// `names` are the names it carried (before and after a rename), since elements name it by name.
export async function definitionImpact(
  kind: VersionedKind, id: string, names: string[],
): Promise<ImpactEntry[]> {
  const live = kind === "Bundle" ? null : (await query<{ system_id: string | null; bundle_id: string | null; name: string }>(
    `SELECT system_id, bundle_id, name FROM ${LIVE_TABLE[kind]} WHERE id = $1`, [id])).rows[0] ?? null;
  const seen = new Map<string, ImpactEntry>();
  const addRows = (rows: { id: string; name: string; element_type: string; system_id: string | null; system_name: string }[]) => {
    for (const e of rows) seen.set(e.id, { id: e.id, name: e.name, elementType: e.element_type, systemId: e.system_id, systemName: e.system_name });
  };
  if (kind !== "Bundle" && live?.system_id) {
    addRows((await query<{ id: string; name: string; element_type: string; system_id: string | null; system_name: string }>(
      `SELECT DISTINCT e.id, e.name, e.element_type, e.system_id, s.name AS system_name
       FROM contour_record r JOIN contour_element e ON e.id = r.element_id JOIN contour_element s ON s.id = COALESCE(e.system_id, e.id)
       WHERE s.id = $1 AND jsonb_typeof(r.body -> $2) = 'array' AND (r.body -> $2) ?| $3::text[]`,
      [live.system_id, DEF_TABLE[kind as DefKind].field, names])).rows);
  }
  // The Bundles that hold it, then every Bundle that includes one of those.
  const holders = kind === "Bundle" ? [id]
    : live?.bundle_id ? [live.bundle_id]
    : (await query<{ bundle_id: string }>("SELECT bundle_id FROM contour_bundle_member WHERE kind = $1 AND definition_id = $2", [kind, id])).rows.map((r) => r.bundle_id);
  if (holders.length) {
    const bn = (await query<{ name: string }>(
      `WITH RECURSIVE up(id) AS (
         SELECT unnest($1::uuid[])
         UNION SELECT i.bundle_id FROM contour_bundle_include i JOIN up ON i.included_bundle_id = up.id
       ) SELECT b.name FROM contour_bundle b JOIN up ON up.id = b.id`, [holders])).rows.map((r) => r.name);
    const extra = kind === "Bundle" ? names : [];
    addRows((await query<{ id: string; name: string; element_type: string; system_id: string | null; system_name: string }>(
      `SELECT DISTINCT e.id, e.name, e.element_type, e.system_id, s.name AS system_name
       FROM contour_record r JOIN contour_element e ON e.id = r.element_id JOIN contour_element s ON s.id = COALESCE(e.system_id, e.id)
       WHERE jsonb_typeof(r.body -> 'bundles') = 'array' AND (r.body -> 'bundles') ?| $1::text[]`,
      [[...new Set([...bn, ...extra])]])).rows);
  }
  return [...seen.values()].sort((a, b) =>
    a.systemName.localeCompare(b.systemName) || a.elementType.localeCompare(b.elementType) || a.name.localeCompare(b.name));
}

export interface DiffDefinitionResult {
  kind: VersionedKind;
  id: string;
  from: number;
  to: number;
  fromName: string | null;
  toName: string | null;
  fromDescription: string;
  toDescription: string;
  fromBody: Record<string, unknown> | null;
  toBody: Record<string, unknown> | null;
  impact: ImpactEntry[];
}

export async function diffDefinition(
  kind: string, name: string, fromVersion?: number | null, toVersion?: number | null, home?: Home,
): Promise<DiffDefinitionResult> {
  const k = defKind(kind);
  const id = await definitionIdByName(k, name, home);
  const latest = (await query<{ v: number | null }>(
    "SELECT MAX(version)::int AS v FROM contour_definition_version WHERE definition_id = $1", [id])).rows[0].v;
  if (latest == null) throw new NotFound(`No ${k} named '${name}' has recorded versions`);
  const to = toVersion ?? latest;
  const from = fromVersion ?? to - 1;
  const at = async (v: number) => {
    const r = (await query<{ name: string | null; description: string; body: Record<string, unknown> | null }>(
      "SELECT name, description, body FROM contour_definition_version WHERE definition_id = $1 AND version = $2", [id, v])).rows[0];
    if (!r) throw new NoSuchRevision(`${k} '${name}' has no version ${v}`);
    return r;
  };
  const [a, b] = [await at(from), await at(to)];
  // Elements reference a definition by name: whoever names either side's name is affected.
  const names = [...new Set([a.name, b.name, name].filter((n): n is string => !!n))];
  return {
    kind: k, id, from, to, fromName: a.name, toName: b.name,
    fromDescription: a.description, toDescription: b.description, fromBody: a.body, toBody: b.body,
    impact: await definitionImpact(k, id, names),
  };
}


// ---------------------------------------------------------------------------
// Search Functions
// ---------------------------------------------------------------------------
export async function searchSpecifications(params: {
  query?: string | null;
  elementType?: string | null;
  name?: string | null;
  exactName?: string | null;
  systemId?: string | null;
  componentId?: string | null;
  page?: number;
  pageSize?: number;
}): Promise<{ items: { id: string; name: string; elementType: string }[]; total: number }> {
  const page = Math.max(params.page ?? 1, 1);
  const pageSize = Math.min(Math.max(params.pageSize ?? 20, 1), 200);

  const conds: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, val: unknown) => { args.push(val); conds.push(sql.replace("$?", `$${args.length}`)); };

  if (params.elementType) add("e.element_type = $?", params.elementType);
  if (params.name) add("e.name ILIKE $?", `%${params.name}%`);
  if (params.exactName) add("e.name = $?", params.exactName);
  // Everything in a System, the System itself included (its scope).
  if (params.systemId) add("COALESCE(e.system_id, e.id)::text = $?", params.systemId);
  if (params.componentId) {
    args.push(params.componentId);
    conds.push(`e.id IN (SELECT to_element_id FROM contour_relationship
      WHERE from_element_id = $${args.length} AND verb IN ('performs','owns','produces'))`);
  }
  let rankSql = "";
  if (params.query) {
    args.push(params.query);
    const p = `$${args.length}`;
    conds.push(`r.search_tsv @@ plainto_tsquery('english', ${p})`);
    rankSql = `, ts_rank(r.search_tsv, plainto_tsquery('english', ${p})) AS rank`;
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const order = params.query ? "ORDER BY rank DESC, e.name ASC" : "ORDER BY e.name ASC";

  const total = Number(
    (await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM contour_element e JOIN contour_record r ON r.element_id = e.id ${where}`,
      args,
    )).rows[0].count,
  );
  args.push(pageSize, (page - 1) * pageSize);
  const items = (await query<{ id: string; name: string; element_type: string }>(
    `SELECT e.id, e.name, e.element_type${rankSql}
     FROM contour_element e JOIN contour_record r ON r.element_id = e.id
     ${where} ${order} LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  )).rows;

  return {
    items: items.map((i) => ({ id: i.id, name: i.name, elementType: i.element_type })),
    total,
  };
}

// Search Requirements / Search Guardrails: across every home, or one System's own definitions.
async function searchDefinitions(table: string, q: string, systemId?: string | null): Promise<DefinitionRow[]> {
  return (await query<DefinitionRow>(
    `${DEFINITION_SELECT(table)}
     WHERE d.search_tsv @@ plainto_tsquery('english', $1) AND ($2::text IS NULL OR d.system_id::text = $2)
     ORDER BY ts_rank(d.search_tsv, plainto_tsquery('english', $1)) DESC, d.name ASC`,
    [q || "", systemId ?? null],
  )).rows;
}
export const searchRequirements = (q: string, systemId?: string | null) => searchDefinitions("contour_requirement", q, systemId);
export const searchGuardrails = (q: string, systemId?: string | null) => searchDefinitions("contour_guardrail", q, systemId);

// Resolve a System's own definitions by exact name in one bounded query (name = ANY(names)), not
// one lookup per name (Requirement: Definitions Resolve In One Query). A global Bundle's member is
// never reached by its own name, so it is never returned here. Names with no matching definition are
// simply absent from the result — a gap, never an error. An empty set returns nothing without querying.
async function resolveDefinitions(table: string, names: string[], systemId: string): Promise<DefinitionRow[]> {
  const unique = [...new Set((names || []).filter((n) => typeof n === "string" && n.length))];
  if (!unique.length) return [];
  return (await query<DefinitionRow>(
    `${DEFINITION_SELECT(table)} WHERE d.name = ANY($1) AND d.system_id::text = $2 ORDER BY d.name ASC`,
    [unique, systemId],
  )).rows;
}
export const resolveRequirements = (names: string[], systemId: string) => resolveDefinitions("contour_requirement", names, systemId);
export const resolveGuardrails = (names: string[], systemId: string) => resolveDefinitions("contour_guardrail", names, systemId);

// Resolve asked for all: every one of a System's own definitions, referenced or not, in the same
// single query (how the Console lists a System's definitions).
async function allDefinitions(table: string, systemId: string): Promise<DefinitionRow[]> {
  return (await query<DefinitionRow>(
    `${DEFINITION_SELECT(table)} WHERE d.system_id::text = $1 ORDER BY d.name ASC`, [systemId],
  )).rows;
}
export const allRequirements = (systemId: string) => allDefinitions("contour_requirement", systemId);
export const allGuardrails = (systemId: string) => allDefinitions("contour_guardrail", systemId);


// Helper used by Check Model / Render Diagram: is this the id of a stored System?
export async function systemExists(systemId: string): Promise<boolean> {
  const r = await query(
    "SELECT 1 FROM contour_element WHERE id::text = $1 AND element_type = $2 LIMIT 1",
    [systemId, ElementType.System],
  );
  return r.rowCount! > 0;
}

export { pool };
