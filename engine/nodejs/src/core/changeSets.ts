// Change Sets — the engine Functions Open Change Set, Stage Change, Diff Change Set, Commit Change
// Set, Abandon Change Set, Mark Change Set Implemented and List Change Sets (contour-engine.yaml).
//
// A Change Set groups changes to one System's elements, and to the Requirement and Guardrail
// definitions they reference, so they are drafted, reviewed and committed as one unit and their
// before and after can be shown per change. Staged changes live in contour_staged_change, apart
// from the model's current state, and no read but the Change Set's own shows them (Guardrail:
// Draft Never Read As Current). Commit applies them through the ordinary element and definition
// writes, in one transaction under the engine-wide write lock, tagging every version it writes —
// healed dependents included — with the Change Set (Change Set Commits Atomically, Cascaded Writes
// Name Their Change Set).
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, runOnClient, withTransaction } from "./db.js";
import { ALL_ELEMENT_TYPES, ElementType, type ElementType as ElementTypeT } from "./contour.js";
import {
  BaselineMoved, ChangeSetNotOpen, ElementRejected, InvalidDefinition, NameTaken, NotADraft, NotCommitted,
  NotFound, OutsideChangeSetSystem, StillReferenced, UnmergedBranches, VersionConflict, type MovedTarget,
} from "./errors.js";
import { checkModel } from "./checkModel.js";
import { diffBodies, diffElementMeta, type Change } from "./diff.js";
import {
  DEF_TABLE, definitionImpact, deleteDefinitionTx, deleteElementTx, lockElementWrites, storeDefinitionTx,
  storeElementTx, summarize, type DefKind, type ImpactEntry, type VersionRow, type VersionedKind,
} from "./service.js";
import { deleteBundleTx, retrieveBundle, storeBundleTx } from "./bundles.js";
import { computeEffective, effectiveDelta, loadEffectiveModel, type EffectiveDelta } from "./effective.js";

export type ChangeSetStatus = "draft" | "committed" | "implemented" | "abandoned";
export type TargetKind = "Element" | VersionedKind;
export type Operation = "store" | "delete";

interface ChangeSetRow {
  id: string; system_id: string; title: string; ticket: string | null; status: ChangeSetStatus;
  opened_by: string | null; opened_at: Date; committed_at: Date | null; implemented_at: Date | null;
  abandoned_at: Date | null; revision: string | null;
}
interface StagedRow {
  change_set_id: string; target_kind: TargetKind; target_id: string; operation: Operation;
  base_version: number; payload: Record<string, unknown> | null; change_note: string | null; seq: string;
  staged_by: string | null;
}

export interface ChangeSet {
  id: string; systemId: string; title: string; ticket: string | null; status: ChangeSetStatus;
  openedBy: string | null; openedAt: Date; committedAt: Date | null; implementedAt: Date | null;
  abandonedAt: Date | null; revision: string | null;
}
const dto = (r: ChangeSetRow): ChangeSet => ({
  id: r.id, systemId: r.system_id, title: r.title, ticket: r.ticket, status: r.status, openedBy: r.opened_by,
  openedAt: r.opened_at, committedAt: r.committed_at, implementedAt: r.implemented_at,
  abandonedAt: r.abandoned_at, revision: r.revision,
});

export interface StagedChange {
  changeSetId: string; targetKind: TargetKind; targetId: string; operation: Operation;
  baseVersion: number; payload: Record<string, unknown> | null; changeNote: string | null;
}
const stagedDto = (r: StagedRow): StagedChange => ({
  changeSetId: r.change_set_id, targetKind: r.target_kind, targetId: r.target_id, operation: r.operation,
  baseVersion: r.base_version, payload: r.payload, changeNote: r.change_note,
});

async function loadChangeSet(c: PoolClient | null, id: string, forUpdate = false): Promise<ChangeSetRow> {
  const sql = `SELECT * FROM contour_change_set WHERE id::text = $1${forUpdate ? " FOR UPDATE" : ""}`;
  const row = (c ? await c.query<ChangeSetRow>(sql, [id]) : await query<ChangeSetRow>(sql, [id])).rows[0];
  if (!row) throw new NotFound(`No Change Set has id ${id}`);
  return row;
}

// ---------------------------------------------------------------------------
// Open Change Set
// ---------------------------------------------------------------------------
export async function openChangeSet(p: {
  systemId: string; title: string; ticket?: string | null; openedBy?: string | null;
}): Promise<ChangeSet> {
  if (!p.title?.trim()) throw new Error("A Change Set needs a title.");
  const sys = (await query<{ id: string }>(
    "SELECT id FROM contour_element WHERE id::text = $1 AND element_type = $2", [p.systemId, ElementType.System])).rows[0];
  if (!sys) throw new NotFound(`No System has id ${p.systemId}`);
  const row = (await query<ChangeSetRow>(
    `INSERT INTO contour_change_set (id, system_id, title, ticket, opened_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [randomUUID(), sys.id, p.title.trim(), p.ticket?.trim() || null, p.openedBy ?? null])).rows[0];
  return dto(row);
}

// ---------------------------------------------------------------------------
// Stage Change
// ---------------------------------------------------------------------------
export interface StageRequest {
  changeSetId: string;
  targetKind: TargetKind;
  operation: Operation;
  // The target: an element id, or a definition id. Optional for a store of something new (an id is
  // assigned and returned) and for a definition named in the payload.
  id?: string | null;
  // store of an Element: { name, elementType, record, relationships? };
  // store of a Requirement/Guardrail: { name, description }; delete of a definition: { name }.
  payload?: Record<string, unknown> | null;
  expectedVersion?: number | null;
  changeNote?: string | null;
  stagedBy?: string | null;
}

export async function stageChange(req: StageRequest): Promise<StagedChange> {
  const cs = await loadChangeSet(null, req.changeSetId).catch((e) => {
    if (e instanceof NotFound) throw new ChangeSetNotOpen(`No Change Set has id ${req.changeSetId}.`);
    throw e;
  });
  if (cs.status !== "draft") throw new ChangeSetNotOpen(`The Change Set is ${cs.status}; it takes no more changes.`);
  if (!["Element", "Requirement", "Guardrail", "Bundle"].includes(req.targetKind)) throw new Error(`Unknown target kind '${req.targetKind}'.`);
  if (req.operation !== "store" && req.operation !== "delete") throw new Error(`Unknown operation '${req.operation}'.`);

  const payload = { ...(req.payload ?? {}) };
  let targetId: string;
  let current: number;

  if (req.targetKind === "Element") {
    if (req.operation === "store") {
      if (typeof payload.name !== "string" || !payload.name.trim()) throw new Error("An element store needs payload.name.");
      if (typeof payload.elementType !== "string" || !ALL_ELEMENT_TYPES.has(payload.elementType))
        throw new Error("An element store needs a valid payload.elementType.");
    }
    targetId = req.id || (req.operation === "store" ? randomUUID() : "");
    if (!targetId) throw new Error("An element delete needs the element id.");
    const live = (await query<{ id: string; version: number; system_id: string | null; element_type: string }>(
      "SELECT id, version, system_id, element_type FROM contour_element WHERE id::text = $1", [targetId])).rows[0];
    // Change Set Stays In One System: the element (as it is, and as it would be) belongs to the
    // Change Set's System — or is that System itself.
    const scopeOfIt = (type: string, systemId: string | null, id: string) => (type === ElementType.System ? id : systemId);
    if (live && scopeOfIt(live.element_type, live.system_id, live.id) !== cs.system_id) throw new OutsideChangeSetSystem();
    if (req.operation === "store") {
      if (payload.elementType === ElementType.System && targetId !== cs.system_id) throw new OutsideChangeSetSystem(
        "A Change Set can change only its own System element, not another System.");
      payload.systemId = payload.elementType === ElementType.System ? null : cs.system_id;
      payload.name = (payload.name as string).trim();
    }
    current = live?.version ?? 0;
  } else {
    // A definition or Bundle of the Change Set's System. The shared library (a global Bundle and its
    // members) belongs to no System, so a System's Change Set never stages it (Change Set Stays In One System).
    const table = req.targetKind === "Bundle" ? "contour_bundle" : DEF_TABLE[req.targetKind as DefKind].table;
    if (req.operation === "store" && (typeof payload.name !== "string" || (req.targetKind !== "Bundle" && typeof payload.description !== "string")))
      throw new Error(req.targetKind === "Bundle" ? "A Bundle store needs payload.name." : "A definition store needs payload.name and payload.description.");
    if (payload.bundleId) throw new OutsideChangeSetSystem(
      "A global Bundle's members belong to no System; change the shared library on its own, not in a System's Change Set.");
    let live: { id: string; version: number; name: string; system_id: string | null } | undefined;
    if (req.id) live = (await query<{ id: string; version: number; name: string; system_id: string | null }>(
      `SELECT id, version, name, system_id FROM ${table} WHERE id::text = $1`, [req.id])).rows[0];
    else if (typeof payload.name === "string") live = (await query<{ id: string; version: number; name: string; system_id: string | null }>(
      req.targetKind === "Bundle"
        ? `SELECT id, version, name, system_id FROM ${table} WHERE name = $1`
        : `SELECT id, version, name, system_id FROM ${table} WHERE name = $1 AND system_id = $2`,
      req.targetKind === "Bundle" ? [payload.name] : [payload.name, cs.system_id])).rows[0];
    if (live && live.system_id !== cs.system_id) throw new OutsideChangeSetSystem(
      live.system_id === null ? "A global Bundle (or one of its members) belongs to no System; change the shared library on its own."
        : "The definition belongs to a different System than the Change Set.");
    targetId = req.id || live?.id || (req.operation === "store" ? randomUUID() : "");
    if (!targetId) throw new VersionConflict(0, `No ${req.targetKind} named '${payload.name}' exists to delete.`);
    if (req.operation === "delete" && !payload.name) payload.name = live?.name;
    payload.systemId = cs.system_id;
    current = live?.version ?? 0;
  }

  if (req.expectedVersion != null && req.expectedVersion !== current) throw new VersionConflict(current);
  if (req.operation === "delete" && current === 0) throw new VersionConflict(0, "There is nothing to delete.");

  // Restaging a target replaces its payload but keeps the version the first staging was based on
  // (unless the caller names one), so Commit still sees a target that moved in between.
  const row = (await query<StagedRow>(
    `INSERT INTO contour_staged_change
       (change_set_id, target_kind, target_id, operation, base_version, payload, change_note, staged_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $9)
     ON CONFLICT (change_set_id, target_kind, target_id) DO UPDATE SET
       operation = EXCLUDED.operation, payload = EXCLUDED.payload, change_note = EXCLUDED.change_note,
       staged_at = now(), staged_by = EXCLUDED.staged_by,
       base_version = CASE WHEN $8 THEN EXCLUDED.base_version ELSE contour_staged_change.base_version END
     RETURNING *`,
    [cs.id, req.targetKind, targetId, req.operation, current, JSON.stringify(payload), req.changeNote ?? null,
      req.expectedVersion != null, req.stagedBy ?? null],
  )).rows[0];
  return stagedDto(row);
}

// ---------------------------------------------------------------------------
// List Change Sets
// ---------------------------------------------------------------------------
export interface ChangeSetListItem {
  changeSet: ChangeSet;
  // For a draft: what it stages — an advisory that someone is already changing these targets.
  targets: { targetKind: TargetKind; id: string; name: string; operation: Operation }[];
  // The git branches registered for this Change Set (none while it is still ephemeral).
  refs: ChangeSetRef[];
}

// Given `elementIds`, only the Change Sets that touched any of them — wrote a version of it, or
// (a draft) stage it — are listed.
export async function listChangeSets(
  systemId: string, status?: ChangeSetStatus | null, elementIds?: string[] | null,
): Promise<ChangeSetListItem[]> {
  const ids = elementIds ? elementIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : null;
  const sets = (await query<ChangeSetRow>(
    `SELECT * FROM contour_change_set cs WHERE system_id::text = $1 AND ($2::text IS NULL OR status = $2)
       AND ($3::uuid[] IS NULL
            OR EXISTS (SELECT 1 FROM contour_element_version v WHERE v.change_set_id = cs.id AND v.element_id = ANY($3::uuid[]))
            OR EXISTS (SELECT 1 FROM contour_staged_change sc WHERE sc.change_set_id = cs.id AND sc.target_id = ANY($3::uuid[])))
     ORDER BY opened_at DESC`, [systemId, status ?? null, ids])).rows;
  const drafts = sets.filter((s) => s.status === "draft").map((s) => s.id);
  const staged = drafts.length ? (await query<StagedRow>(
    "SELECT * FROM contour_staged_change WHERE change_set_id = ANY($1::uuid[]) ORDER BY seq", [drafts])).rows : [];
  const names = await summarize(staged.filter((s) => s.target_kind === "Element").map((s) => s.target_id));
  const refs = await refsOf(sets.map((s) => s.id));
  return sets.map((cs) => ({
    changeSet: dto(cs),
    refs: refs.filter((r) => r.changeSetId === cs.id),
    targets: staged.filter((s) => s.change_set_id === cs.id).map((s) => ({
      targetKind: s.target_kind, id: s.target_id, operation: s.operation,
      name: String(s.payload?.name ?? names.get(s.target_id)?.name ?? s.target_id),
    })),
  }));
}

// ---------------------------------------------------------------------------
// Diff Change Set
// ---------------------------------------------------------------------------
export interface ChangeSetTargetDiff {
  targetKind: TargetKind;
  id: string;
  name: string;
  operation: Operation;
  // True for an element the Change Set did not stage but re-stored as a side effect (healing).
  cascaded?: boolean;
  changes: Change[];
}
export interface ChangeSetDiff {
  changeSet: ChangeSet;
  draft: boolean;
  changes: ChangeSetTargetDiff[];
  impact: ImpactEntry[];
}

const ELEMENT_ADDED = (type: string): Change => ({
  field: "element", kind: "added", value: type,
  implication: `New ${type} — allocate and realize it in code; anything that already named it now resolves.`,
});
const ELEMENT_REMOVED: Change = {
  field: "element", kind: "removed",
  implication: "The element is removed — every element that names it holds a gap until the reference is removed or re-pointed; delete or move the code that realized it.",
};
type DefSide = { name: string | null; description: string; body?: Record<string, unknown> | null };
const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

// Changes to what a Bundle holds, and to a definition's or Bundle's category and status.
function bodyChanges(kind: VersionedKind, from: Record<string, unknown> | null | undefined, to: Record<string, unknown> | null | undefined): Change[] {
  const out: Change[] = [];
  const a = from ?? {}, b = to ?? {};
  for (const field of ["requirements", "guardrails", "bundles"] as const) {
    const before = new Set(asList(a[field])), after = new Set(asList(b[field]));
    for (const n of after) if (!before.has(n)) out.push({ field, kind: "added", name: n,
      implication: field === "bundles"
        ? `Bundle '${n}' is now included — everything it holds now binds every element that applies this Bundle, in every System that does.`
        : `${field === "requirements" ? "Requirement" : "Guardrail"} '${n}' joins the Bundle — it now binds every element that applies it (see impact); each must be graded against it.` });
    for (const n of before) if (!after.has(n)) out.push({ field, kind: "removed", name: n,
      implication: `'${n}' leaves the Bundle — it no longer binds the elements that applied it only through this Bundle.` });
  }
  if ((a.category ?? null) !== (b.category ?? null) && (from || to)) out.push({ field: "category", kind: "changed", value: b.category ?? null,
    implication: "Category is informational; it is not checked." });
  if ((a.status ?? "active") !== (b.status ?? "active") && from && to) out.push({ field: "status", kind: "changed", value: b.status ?? "active",
    implication: b.status === "deprecated"
      ? `${kind} deprecated — it still applies wherever it is in effect; no new code should rely on it, and the checker reports every element it still binds.`
      : `${kind} is active again.` });
  return out;
}

function definitionChanges(kind: VersionedKind, from: DefSide | null, to: DefSide | null): Change[] {
  const what = kind === "Requirement" ? "obligation" : kind === "Guardrail" ? "boundary" : "set of rules";
  if (!from && to) return [{ field: "definition", kind: "added", value: to.description,
    implication: `New ${kind} — a new ${what}; it binds the elements that reference it.` }, ...bodyChanges(kind, null, to.body)];
  if (from && !to) return [{ field: "definition", kind: "removed", value: from.description,
    implication: `${kind} removed — no element may still reference it.` }];
  const out: Change[] = [];
  if (from && to && from.name != null && to.name != null && from.name !== to.name) out.push({
    field: "name", kind: "changed", value: to.name,
    implication: `Renamed from '${from.name}' — elements reference definitions by name; each one naming '${from.name}' must be updated.` });
  if (from && to && from.description !== to.description) out.push({
    field: "description", kind: "changed", value: to.description,
    implication: `The ${what} changed for every element that references it (see impact) — re-grade each against the new wording; their records did not change.` });
  if (from && to) out.push(...bodyChanges(kind, from.body, to.body));
  return out;
}

export async function diffChangeSet(id: string): Promise<ChangeSetDiff> {
  const cs = await loadChangeSet(null, id);
  return cs.status === "draft" ? diffDraft(cs) : diffApplied(cs);
}

// A draft: each staged change against the target as it is now.
async function diffDraft(cs: ChangeSetRow): Promise<ChangeSetDiff> {
  const staged = (await query<StagedRow>(
    "SELECT * FROM contour_staged_change WHERE change_set_id = $1 ORDER BY seq", [cs.id])).rows;
  const elIds = staged.filter((s) => s.target_kind === "Element").map((s) => s.target_id);
  const live = new Map((await query<{
    id: string; name: string; element_type: string; system_id: string | null; body: Record<string, unknown>;
  }>(
    `SELECT e.id, e.name, e.element_type, e.system_id, COALESCE(r.body, '{}'::jsonb) AS body
     FROM contour_element e LEFT JOIN contour_record r ON r.element_id = e.id WHERE e.id = ANY($1::uuid[])`,
    [elIds])).rows.map((e) => [e.id, e]));

  const out: ChangeSetTargetDiff[] = [];
  const changedDefs: { kind: VersionedKind; id: string; names: string[] }[] = [];
  for (const s of staged) {
    const p = s.payload ?? {};
    if (s.target_kind === "Element") {
      const cur = live.get(s.target_id);
      const name = String(p.name ?? cur?.name ?? s.target_id);
      let changes: Change[];
      if (s.operation === "delete") changes = cur ? [ELEMENT_REMOVED] : [];
      else {
        const type = String(p.elementType);
        const record = (p.record ?? {}) as Record<string, unknown>;
        changes = cur
          ? [...diffBodies(type, cur.body, record), ...diffElementMeta(
            { name: cur.name, elementType: cur.element_type, systemId: cur.system_id, relationships: null, deleted: false },
            { name, elementType: type, systemId: (p.systemId as string | null) ?? null, relationships: null, deleted: false },
            (x) => x)]
          : [ELEMENT_ADDED(type), ...diffBodies(type, {}, record)];
      }
      out.push({ targetKind: "Element", id: s.target_id, name, operation: s.operation, changes });
    } else {
      const kind = s.target_kind as VersionedKind;
      const table = kind === "Bundle" ? "contour_bundle" : DEF_TABLE[kind as DefKind].table;
      const curRow = (await query<{ name: string; description: string; category: string | null; status: string }>(
        `SELECT name, description, category, status FROM ${table} WHERE id = $1`, [s.target_id])).rows[0] ?? null;
      let cur: DefSide | null = curRow ? { name: curRow.name, description: curRow.description, body: { category: curRow.category, status: curRow.status } } : null;
      if (cur && kind === "Bundle") {
        const v = await retrieveBundle(curRow!.name);
        cur = { ...cur, body: { category: v.category, status: v.status, requirements: v.requirements, guardrails: v.guardrails, bundles: v.bundles } };
      }
      const pBody = kind === "Bundle"
        ? { category: p.category ?? cur?.body?.category ?? null, status: p.status ?? cur?.body?.status ?? "active",
            requirements: p.requirements ?? cur?.body?.requirements ?? [], guardrails: p.guardrails ?? cur?.body?.guardrails ?? [],
            bundles: p.bundles ?? cur?.body?.bundles ?? [] }
        : { category: p.category !== undefined ? p.category : cur?.body?.category ?? null, status: p.status ?? cur?.body?.status ?? "active" };
      const to: DefSide | null = s.operation === "delete" ? null
        : { name: String(p.name), description: String(p.description ?? cur?.description ?? ""), body: pBody };
      const name = String(p.name ?? cur?.name ?? s.target_id);
      out.push({ targetKind: kind, id: s.target_id, name, operation: s.operation, changes: definitionChanges(kind, cur, to) });
      changedDefs.push({ kind, id: s.target_id, names: [cur?.name, to?.name].filter((n): n is string => !!n) });
    }
  }
  return { changeSet: dto(cs), draft: true, changes: out, impact: await impactOf(changedDefs) };
}

// A committed (or implemented) Change Set: every version tagged with it against the version before.
async function diffApplied(cs: ChangeSetRow): Promise<ChangeSetDiff> {
  const staged = (await query<StagedRow>(
    "SELECT * FROM contour_staged_change WHERE change_set_id = $1 ORDER BY seq", [cs.id])).rows;
  const stagedEl = new Set(staged.filter((s) => s.target_kind === "Element").map((s) => s.target_id));
  const tagged = (await query<VersionRow>(
    "SELECT * FROM contour_element_version WHERE change_set_id = $1 ORDER BY element_id, version", [cs.id])).rows;

  const byEl = new Map<string, VersionRow[]>();
  for (const v of tagged) byEl.set(v.element_id, [...(byEl.get(v.element_id) ?? []), v]);
  const allRelTargets = tagged.flatMap((v) => (v.relationships ?? []).map((r) => r.toElementId));
  const prevRows = new Map<string, VersionRow>();
  for (const [elId, vs] of byEl) {
    const prev = (await query<VersionRow>(
      "SELECT * FROM contour_element_version WHERE element_id = $1 AND version = $2", [elId, vs[0].version - 1])).rows[0];
    if (prev) { prevRows.set(elId, prev); allRelTargets.push(...(prev.relationships ?? []).map((r) => r.toElementId)); }
  }
  const names = await summarize([...byEl.keys(), ...allRelTargets]);
  const nameOf = (x: string) => names.get(x)?.name ?? x;

  const out: ChangeSetTargetDiff[] = [];
  for (const [elId, vs] of byEl) {
    const last = vs[vs.length - 1];
    const prev = prevRows.get(elId);
    const type = last.element_type ?? prev?.element_type ?? "";
    const meta = (r: VersionRow) => ({
      name: r.name, elementType: r.element_type, systemId: r.system_id, relationships: r.relationships, deleted: r.deleted,
    });
    let changes: Change[];
    if (!prev || prev.deleted) changes = last.deleted ? [] : [ELEMENT_ADDED(type), ...diffBodies(type, {}, last.body)];
    else changes = [...(last.deleted ? [] : diffBodies(type, prev.body, last.body)), ...diffElementMeta(meta(prev), meta(last), nameOf)];
    out.push({
      targetKind: "Element", id: elId, name: last.name ?? nameOf(elId), operation: last.deleted ? "delete" : "store",
      ...(stagedEl.has(elId) ? {} : { cascaded: true }), changes,
    });
  }

  const defTagged = (await query<{
    definition_id: string; kind: VersionedKind; version: number; name: string | null; description: string; deleted: boolean;
    body: Record<string, unknown> | null;
  }>(
    `SELECT definition_id, kind, version, name, description, deleted, body FROM contour_definition_version
     WHERE change_set_id = $1 ORDER BY definition_id, version`, [cs.id])).rows;
  const changedDefs: { kind: VersionedKind; id: string; names: string[] }[] = [];
  const defIds = [...new Set(defTagged.map((d) => d.definition_id))];
  for (const defId of defIds) {
    const vs = defTagged.filter((d) => d.definition_id === defId);
    const last = vs[vs.length - 1];
    const prev = (await query<{ name: string | null; description: string; deleted: boolean; body: Record<string, unknown> | null }>(
      "SELECT name, description, deleted, body FROM contour_definition_version WHERE definition_id = $1 AND version = $2",
      [defId, vs[0].version - 1])).rows[0];
    const from = prev && !prev.deleted ? prev : null;
    const to = last.deleted ? null : last;
    out.push({
      targetKind: last.kind, id: defId, name: last.name ?? prev?.name ?? defId, operation: last.deleted ? "delete" : "store",
      changes: definitionChanges(last.kind, from, to),
    });
    changedDefs.push({ kind: last.kind, id: defId, names: [prev?.name, last.name].filter((n): n is string => !!n) });
  }
  return { changeSet: dto(cs), draft: false, changes: out, impact: await impactOf(changedDefs) };
}

// Definition Change Shows Its Impact: every element, in every System, a changed definition or Bundle binds.
async function impactOf(defs: { kind: VersionedKind; id: string; names: string[] }[]): Promise<ImpactEntry[]> {
  const seen = new Map<string, ImpactEntry>();
  for (const d of defs) {
    if (!d.names.length) continue;
    for (const e of await definitionImpact(d.kind, d.id, [...new Set(d.names)])) seen.set(e.id, e);
  }
  return [...seen.values()].sort((a, b) =>
    a.systemName.localeCompare(b.systemName) || a.elementType.localeCompare(b.elementType) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Commit Change Set
// ---------------------------------------------------------------------------
// Elements are stored in an order where what is referred to usually exists before what refers to
// it, so few references wait for healing; healing still resolves the rest within the commit.
const STORE_ORDER: string[] = [
  ElementType.System, ElementType.DataObject, ElementType.Event, ElementType.Function,
  ElementType.Component, ElementType.Interface, ElementType.Actor,
];

// What applying a Change Set's staged changes over the current model found.
interface ApplyReport {
  moved: MovedTarget[];
  // Writes the metamodel or persisted state refused, each prefixed with the staged target's name.
  rejected: string[];
  // Contradictions the Change Set would introduce into its System — not those it already had.
  introduced: { rule: string; finding: string }[];
  // Gaps it would open, likewise.
  opened: { rule: string; finding: string; topDown: string; bottomUp: string }[];
}

// Apply every staged change inside the caller's transaction (which holds the write lock), in
// dependency order: definitions, then elements, then deletions — each through the ordinary write,
// versioned with the Change Set. `stopAtFirst` is Commit (the first refusal ends it); otherwise
// (Preview) each change runs in its own savepoint and every refusal is collected.
async function applyStaged(
  c: PoolClient, cs: ChangeSetRow, staged: StagedRow[],
  opts: { committedBy?: string | null; stopAtFirst: boolean },
): Promise<ApplyReport> {
  const report: ApplyReport = { moved: [], rejected: [], introduced: [], opened: [] };

  // Commit Refuses Moved Baselines: every target is still at the version it was staged against.
  for (const s of staged) {
    const table = s.target_kind === "Element" ? "contour_element" : s.target_kind === "Bundle" ? "contour_bundle" : DEF_TABLE[s.target_kind as DefKind].table;
    const cur = (await c.query<{ version: number; name: string }>(
      `SELECT version, name FROM ${table} WHERE id = $1`, [s.target_id])).rows[0];
    const currentVersion = cur?.version ?? 0;
    if (currentVersion !== s.base_version) report.moved.push({
      targetKind: s.target_kind, id: s.target_id, name: String(s.payload?.name ?? cur?.name ?? s.target_id),
      baseVersion: s.base_version, currentVersion,
    });
  }
  if (report.moved.length && opts.stopAtFirst) return report;

  const before = await checkModel(cs.system_id, c);
  const prov = (s: StagedRow) => ({ changeNote: s.change_note ?? cs.title, changedBy: s.staged_by ?? opts.committedBy ?? null, changeSetId: cs.id });
  const label = (s: StagedRow) => String(s.payload?.name ?? s.target_id);

  const defs = staged.filter((s) => s.target_kind === "Requirement" || s.target_kind === "Guardrail");
  const bundles = staged.filter((s) => s.target_kind === "Bundle");
  const els = staged.filter((s) => s.target_kind === "Element");
  // A Bundle may include another staged Bundle: store the included one first.
  const bundleStores = bundles.filter((b) => b.operation === "store");
  const orderedBundles: StagedRow[] = [];
  const pending = [...bundleStores];
  while (pending.length) {
    const i = pending.findIndex((b) => !asList(b.payload?.bundles).some((n) => pending.some((o) => o !== b && o.payload?.name === n)));
    orderedBundles.push(...pending.splice(i < 0 ? 0 : i, 1));
  }
  const ordered = [
    ...defs.filter((d) => d.operation === "store"),
    ...orderedBundles,
    ...els.filter((s) => s.operation === "store").sort((a, b) =>
      STORE_ORDER.indexOf(String(a.payload?.elementType)) - STORE_ORDER.indexOf(String(b.payload?.elementType))
      || Number(a.seq) - Number(b.seq)),
    ...els.filter((e) => e.operation === "delete"),
    ...bundles.filter((b) => b.operation === "delete"),
    ...defs.filter((d) => d.operation === "delete"),
  ];

  const applyOne = async (s: StagedRow) => {
    const p = s.payload ?? {};
    if (s.target_kind === "Element") {
      if (s.operation === "delete") { await deleteElementTx(c, s.target_id, prov(s)); return; }
      await storeElementTx(c, {
        element: { id: s.target_id, name: String(p.name), elementType: p.elementType as ElementTypeT, systemId: (p.systemId as string | null) ?? null },
        record: (p.record ?? {}) as Record<string, unknown>,
        relationships: (p.relationships ?? []) as never,
        ...prov(s),
      }, new Set<string>());
      return;
    }
    const home = { systemId: cs.system_id };
    if (s.target_kind === "Bundle") {
      if (s.operation === "delete") { await deleteBundleTx(c, String(p.name), prov(s)); return; }
      await storeBundleTx(c, {
        id: s.target_id, name: String(p.name), description: p.description as string | undefined, category: p.category as string | null | undefined,
        status: p.status as string | undefined, systemId: cs.system_id,
        requirements: p.requirements as string[] | undefined, guardrails: p.guardrails as string[] | undefined, bundles: p.bundles as string[] | undefined,
      }, prov(s));
      return;
    }
    const k = s.target_kind as DefKind;
    if (s.operation === "delete") await deleteDefinitionTx(c, k, String(p.name), home, prov(s));
    else await storeDefinitionTx(c, DEF_TABLE[k].table, k, s.target_id, String(p.name), String(p.description),
      { ...prov(s), home, category: p.category as string | null | undefined, status: p.status as string | undefined });
  };
  const refusal = (e: unknown): string[] | null => {
    if (e instanceof ElementRejected) return e.violations;
    if (e instanceof InvalidDefinition || e instanceof NameTaken || e instanceof StillReferenced) return [e.message];
    return null;
  };

  for (const s of ordered) {
    if (!opts.stopAtFirst) await c.query("SAVEPOINT staged_change");
    try {
      await applyOne(s);
      if (!opts.stopAtFirst) await c.query("RELEASE SAVEPOINT staged_change");
    } catch (e) {
      const why = refusal(e);
      if (!why) throw e;
      report.rejected.push(...why.map((v) => `${label(s)}: ${v}`));
      if (opts.stopAtFirst) return report;
      await c.query("ROLLBACK TO SAVEPOINT staged_change");
    }
  }

  const after = await checkModel(cs.system_id, c);
  const key = (x: { rule: string; finding: string }) => `${x.rule}\u0000${x.finding}`;
  const had = new Set(before.contradictions.map(key));
  const hadGap = new Set(before.gaps.map(key));
  report.introduced = after.contradictions.filter((x) => !had.has(key(x)));
  report.opened = after.gaps.filter((x) => !hadGap.has(key(x)));
  return report;
}

const stagedOf = async (c: PoolClient, csId: string) => (await c.query<StagedRow>(
  "SELECT * FROM contour_staged_change WHERE change_set_id = $1 ORDER BY seq", [csId])).rows;

export async function commitChangeSet(id: string, opts: { committedBy?: string | null } = {}): Promise<ChangeSet> {
  return withTransaction(async (c) => {
    await lockElementWrites(c);
    const cs = await loadChangeSet(c, id, true);
    if (cs.status !== "draft") throw new NotADraft(cs.status);
    // Any refusal throws, which rolls the whole transaction back; the draft stays as it was.
    const r = await applyStaged(c, cs, await stagedOf(c, cs.id), { ...opts, stopAtFirst: true });
    if (r.moved.length) throw new BaselineMoved(r.moved);
    if (r.rejected.length) throw new ElementRejected(r.rejected);
    if (r.introduced.length) throw new ElementRejected(r.introduced.map((x) => `[${x.rule}] ${x.finding}`));
    const row = (await c.query<ChangeSetRow>(
      "UPDATE contour_change_set SET status = 'committed', committed_at = now() WHERE id = $1 RETURNING *", [cs.id])).rows[0];
    return dto(row);
  });
}

// ---------------------------------------------------------------------------
// Preview Change Set
// ---------------------------------------------------------------------------
export interface ChangeSetPreview extends ChangeSetDiff {
  // For a draft: whether Commit would succeed now, and every reason it would not.
  wouldCommit: boolean | null;
  moved: MovedTarget[];
  rejected: string[];
  contradictions: { rule: string; finding: string }[];
  gaps: { rule: string; finding: string; topDown: string; bottomUp: string }[];
  // What each element gains and loses in its effective set (contour.md 3.6), with provenance.
  effectiveSetDelta: EffectiveDelta[];
}

class PreviewRollback extends Error {}

// Run `fn` over a draft Change Set applied exactly as Commit would (each version tagged with it),
// in a transaction that is always rolled back, under the write lock like any write. Nothing is
// kept; `fn` reads the merged state through the client (runOnClient makes query() use it).
export async function withDraftApplied<T>(id: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  let out: { value: T } | null = null;
  try {
    await withTransaction(async (c) => {
      await lockElementWrites(c);
      const cs = await loadChangeSet(c, id);
      if (cs.status !== "draft") throw new NotADraft(cs.status);
      await applyStaged(c, cs, await stagedOf(c, cs.id), { stopAtFirst: false });
      out = { value: await runOnClient(c, () => fn(c)) };
      throw new PreviewRollback();
    });
  } catch (e) {
    if (!(e instanceof PreviewRollback)) throw e;
  }
  return (out as unknown as { value: T }).value;
}

// Applies a draft exactly as Commit would, in a transaction that is always rolled back, under the
// write lock like any write; reports every refusal instead of raising it. Nothing is kept
// (Guardrail: Read-only function). A Change Set that is no longer a draft is shown as Diff Change
// Set shows it.
export async function previewChangeSet(id: string): Promise<ChangeSetPreview> {
  const diff = await diffChangeSet(id);
  if (!diff.draft) return { ...diff, wouldCommit: null, moved: [], rejected: [], contradictions: [], gaps: [], effectiveSetDelta: [] };
  let report: ApplyReport | null = null;
  let delta: EffectiveDelta[] = [];
  const systemId = diff.changeSet.systemId;
  const beforeM = await loadEffectiveModel(systemId);
  const before = { m: beforeM, eff: computeEffective(beforeM) };
  try {
    await withTransaction(async (c) => {
      await lockElementWrites(c);
      const cs = await loadChangeSet(c, id);
      report = await applyStaged(c, cs, await stagedOf(c, cs.id), { stopAtFirst: false });
      const afterM = await loadEffectiveModel(systemId, c);
      delta = effectiveDelta(before, { m: afterM, eff: computeEffective(afterM) });
      throw new PreviewRollback();
    });
  } catch (e) {
    if (!(e instanceof PreviewRollback)) throw e;
  }
  const r = report as unknown as ApplyReport;
  return {
    ...diff,
    wouldCommit: !r.moved.length && !r.rejected.length && !r.introduced.length,
    moved: r.moved, rejected: r.rejected, contradictions: r.introduced, gaps: r.opened, effectiveSetDelta: delta,
  };
}

// ---------------------------------------------------------------------------
// Abandon Change Set / Mark Change Set Implemented
// ---------------------------------------------------------------------------
export async function abandonChangeSet(id: string): Promise<ChangeSet> {
  return withTransaction(async (c) => {
    const cs = await loadChangeSet(c, id, true);
    if (cs.status !== "draft") throw new NotADraft(cs.status);
    await c.query("DELETE FROM contour_staged_change WHERE change_set_id = $1", [cs.id]);
    return dto((await c.query<ChangeSetRow>(
      "UPDATE contour_change_set SET status = 'abandoned', abandoned_at = now() WHERE id = $1 RETURNING *", [cs.id])).rows[0]);
  });
}

// Delete Change Set: a draft and everything staged in it, outright — no record is kept. A committed
// Change Set is history (its versions name it) and is never deleted.
export async function deleteChangeSet(id: string): Promise<void> {
  await withTransaction(async (c) => {
    const cs = await loadChangeSet(c, id, true);
    if (cs.status !== "draft") throw new NotADraft(cs.status);
    await c.query("DELETE FROM contour_staged_change WHERE change_set_id = $1", [cs.id]);
    await c.query("DELETE FROM contour_change_set WHERE id = $1", [cs.id]);
  });
}

// A Change Set's summary (no diff): what a reader needs to show it as a selection.
export async function changeSetSummary(id: string): Promise<ChangeSet & { staged: number }> {
  const cs = await loadChangeSet(null, id);
  const n = (await query<{ n: number }>("SELECT count(*)::int AS n FROM contour_staged_change WHERE change_set_id = $1", [cs.id])).rows[0].n;
  return { ...dto(cs), staged: n };
}

// Mark Change Set Implemented. Implemented Means Merged: when branches are registered, every one must
// have merged (or `force` is given, for a merge the engine was never told about). With no branches
// registered it behaves as it always did (the Change Set may be ephemeral). `revision` defaults to the
// latest merge SHA when branches exist.
export async function markChangeSetImplemented(
  id: string, revision?: string | null, opts: { force?: boolean } = {},
): Promise<ChangeSet> {
  return withTransaction((c) => markImplementedTx(c, id, revision, opts));
}

async function markImplementedTx(
  c: PoolClient, id: string, revision?: string | null, opts: { force?: boolean } = {},
): Promise<ChangeSet> {
  const cs = await loadChangeSet(c, id, true);
  if (cs.status !== "committed") throw new NotCommitted(cs.status);
  const refs = (await c.query<RefRow>(
    "SELECT * FROM contour_change_set_ref WHERE change_set_id = $1 ORDER BY merged_at NULLS FIRST, registered_at", [cs.id])).rows;
  const unmerged = refs.filter((r) => !r.merged_at);
  if (unmerged.length && !opts.force) throw new UnmergedBranches(unmerged.map((r) => ({ repository: r.repository, branch: r.branch })));
  const latestMerge = [...refs].reverse().find((r) => r.merge_sha)?.merge_sha ?? null;
  return dto((await c.query<ChangeSetRow>(
    `UPDATE contour_change_set SET status = 'implemented', implemented_at = now(), revision = $2
     WHERE id = $1 RETURNING *`, [cs.id, revision?.trim() || latestMerge])).rows[0]);
}

// ---------------------------------------------------------------------------
// Git linkage: Link Change Set Branch / Report Branch Merged / Set Baseline
// ---------------------------------------------------------------------------
interface RefRow {
  id: string; change_set_id: string; component_id: string | null; repository: string; branch: string;
  base_sha: string | null; head_sha: string | null; pr_url: string | null; merge_sha: string | null;
  merged_at: Date | null; registered_at: Date;
}
export interface ChangeSetRef {
  id: string; changeSetId: string; componentId: string | null; repository: string; branch: string;
  baseSha: string | null; headSha: string | null; prUrl: string | null; mergeSha: string | null;
  mergedAt: Date | null; registeredAt: Date;
}
const refDto = (r: RefRow): ChangeSetRef => ({
  id: r.id, changeSetId: r.change_set_id, componentId: r.component_id, repository: r.repository, branch: r.branch,
  baseSha: r.base_sha, headSha: r.head_sha, prUrl: r.pr_url, mergeSha: r.merge_sha, mergedAt: r.merged_at,
  registeredAt: r.registered_at,
});

// One spelling per repository, so a webhook's clone URL and the one registered by hand meet:
// git@host:org/repo.git, ssh://git@host/org/repo, https://host/org/repo.git -> host/org/repo.
export function normalizeRepository(raw: string): string {
  let s = raw.trim();
  if (!s) throw new Error("A repository is required.");
  // Only a URL with a scheme can carry a port. Without one, what follows the colon is a path
  // (git@host:group/repo), even when its first part is all digits.
  const url = /^[a-z+]+:\/\//i.test(s);
  s = s.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]+@/, "");
  if (url) s = s.replace(/^([^/:]+):\d+\//, "$1/");
  s = s.replace(/^([^/:]+):/, "$1/").replace(/\.git$/i, "").replace(/\/+$/, "");
  return s.toLowerCase();
}
const normBranch = (b: string) => b.trim().replace(/^refs\/heads\//, "");

async function refsOf(changeSetIds: string[]): Promise<ChangeSetRef[]> {
  if (!changeSetIds.length) return [];
  return (await query<RefRow>(
    "SELECT * FROM contour_change_set_ref WHERE change_set_id = ANY($1::uuid[]) ORDER BY registered_at", [changeSetIds])).rows.map(refDto);
}

export async function listChangeSetRefs(changeSetId: string): Promise<ChangeSetRef[]> {
  await loadChangeSet(null, changeSetId);
  return refsOf([changeSetId]);
}

// Link Change Set Branch: register the git branch that carries (part of) this Change Set's code.
// Re-registering the same repository and branch updates its SHAs and PR. A draft or committed Change
// Set takes branches; an implemented or abandoned one does not.
export async function linkChangeSetBranch(p: {
  changeSetId: string; repository: string; branch: string; componentId?: string | null;
  baseSha?: string | null; headSha?: string | null; prUrl?: string | null;
}): Promise<ChangeSetRef> {
  const cs = await loadChangeSet(null, p.changeSetId);
  if (cs.status !== "draft" && cs.status !== "committed")
    throw new ChangeSetNotOpen(`The Change Set is ${cs.status}; it takes no more branches.`);
  const repository = normalizeRepository(p.repository);
  const branch = normBranch(p.branch);
  if (!branch) throw new Error("A branch is required.");
  if (p.componentId) {
    const comp = (await query<{ system_id: string | null; element_type: string }>(
      "SELECT system_id, element_type FROM contour_element WHERE id::text = $1", [p.componentId])).rows[0];
    if (!comp || comp.element_type !== ElementType.Component) throw new NotFound(`No Component has id ${p.componentId}`);
    if (comp.system_id !== cs.system_id) throw new OutsideChangeSetSystem("The Component belongs to a different System than the Change Set.");
  }
  const row = (await query<RefRow>(
    `INSERT INTO contour_change_set_ref (id, change_set_id, component_id, repository, branch, base_sha, head_sha, pr_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (change_set_id, repository, branch) DO UPDATE SET
       component_id = COALESCE(EXCLUDED.component_id, contour_change_set_ref.component_id),
       base_sha = COALESCE(contour_change_set_ref.base_sha, EXCLUDED.base_sha),
       head_sha = COALESCE(EXCLUDED.head_sha, contour_change_set_ref.head_sha),
       pr_url = COALESCE(EXCLUDED.pr_url, contour_change_set_ref.pr_url)
     RETURNING *`,
    [randomUUID(), cs.id, p.componentId ?? null, repository, branch, p.baseSha?.trim() || null,
      p.headSha?.trim() || null, p.prUrl?.trim() || null])).rows[0];
  return refDto(row);
}

// Set Baseline: anchor a Component's record to a main-branch revision (verified, or just merged).
export async function setComponentBaseline(p: {
  componentId: string; repository: string; revision: string; branch?: string | null; changeSetId?: string | null;
}, c: PoolClient | null = null): Promise<void> {
  const sql = `INSERT INTO contour_component_baseline (component_id, repository, branch, revision, change_set_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (component_id) DO UPDATE SET repository = EXCLUDED.repository, branch = EXCLUDED.branch,
       revision = EXCLUDED.revision, change_set_id = EXCLUDED.change_set_id, updated_at = now()`;
  const args = [p.componentId, normalizeRepository(p.repository), p.branch?.trim() || "main", p.revision.trim(), p.changeSetId ?? null];
  if (c) await c.query(sql, args); else await query(sql, args);
}

export interface ComponentBaseline {
  componentId: string; repository: string; branch: string; revision: string; changeSetId: string | null; updatedAt: Date;
}
export async function getComponentBaselines(systemId: string): Promise<ComponentBaseline[]> {
  return (await query<{ component_id: string; repository: string; branch: string; revision: string; change_set_id: string | null; updated_at: Date }>(
    `SELECT b.* FROM contour_component_baseline b JOIN contour_element e ON e.id = b.component_id
     WHERE e.system_id::text = $1 ORDER BY b.repository`, [systemId])).rows.map((r) => ({
    componentId: r.component_id, repository: r.repository, branch: r.branch, revision: r.revision,
    changeSetId: r.change_set_id, updatedAt: r.updated_at,
  }));
}

export type MergeOutcome = {
  changeSetId: string; ref: ChangeSetRef;
  result: "Implemented" | "Waiting" | "Commit Failed" | "Already Final";
  remaining: { repository: string; branch: string }[];
  detail?: string;
};

// Report Branch Merged: a branch landed on its repository's main branch (from a webhook or a direct
// call). Idempotent: the first merge SHA and time are kept. Moves the Component's baseline. When it
// was the last unmerged branch the Change Set finishes: a draft is committed first (code merged means
// the record lands with it), then marked implemented at the merge SHA. A commit that is refused
// (Baseline Moved, Rejected) leaves the merge recorded and the Change Set as it was, and says so.
export async function reportBranchMerged(p: {
  repository: string; branch: string; mergeSha: string; prUrl?: string | null; changeSetId?: string | null;
  mergedBy?: string | null;
}): Promise<MergeOutcome[]> {
  const repository = normalizeRepository(p.repository);
  const branch = normBranch(p.branch);
  const mergeSha = p.mergeSha?.trim();
  if (!mergeSha) throw new Error("A merge SHA is required.");

  const touched = await withTransaction(async (c) => {
    const refs = (await c.query<RefRow & { status: ChangeSetStatus }>(
      `SELECT r.*, cs.status FROM contour_change_set_ref r JOIN contour_change_set cs ON cs.id = r.change_set_id
       WHERE r.repository = $1 AND r.branch = $2 AND ($3::text IS NULL OR r.change_set_id::text = $3)
         AND cs.status IN ('draft', 'committed')
       FOR UPDATE OF r`, [repository, branch, p.changeSetId ?? null])).rows;
    const out: RefRow[] = [];
    for (const r of refs) {
      const upd = (await c.query<RefRow>(
        `UPDATE contour_change_set_ref SET merge_sha = COALESCE(merge_sha, $2), merged_at = COALESCE(merged_at, now()),
           pr_url = COALESCE($3, pr_url) WHERE id = $1 RETURNING *`, [r.id, mergeSha, p.prUrl?.trim() || null])).rows[0];
      if (upd.component_id) await setComponentBaseline({
        componentId: upd.component_id, repository, revision: upd.merge_sha ?? mergeSha, changeSetId: upd.change_set_id,
      }, c);
      out.push(upd);
    }
    return out;
  });
  if (!touched.length) throw new NotFound(`No open Change Set has a registered branch ${repository}#${branch}.`);

  const results: MergeOutcome[] = [];
  for (const r of touched) {
    const remaining = (await query<{ repository: string; branch: string }>(
      "SELECT repository, branch FROM contour_change_set_ref WHERE change_set_id = $1 AND merged_at IS NULL", [r.change_set_id])).rows;
    const base = { changeSetId: r.change_set_id, ref: refDto(r), remaining };
    if (remaining.length) { results.push({ ...base, result: "Waiting" }); continue; }
    try {
      let status = (await loadChangeSet(null, r.change_set_id)).status;
      if (status === "draft") status = (await commitChangeSet(r.change_set_id, { committedBy: p.mergedBy ?? null })).status;
      if (status === "committed") { await markChangeSetImplemented(r.change_set_id, mergeSha); results.push({ ...base, result: "Implemented" }); }
      else results.push({ ...base, result: "Already Final", detail: `The Change Set is ${status}.` });
    } catch (e) {
      if (e instanceof BaselineMoved || e instanceof ElementRejected || e instanceof NotADraft || e instanceof NotCommitted)
        results.push({ ...base, result: "Commit Failed", detail: e.message });
      else throw e;
    }
  }
  return results;
}

// A committed Change Set with no registered branch is allowed (top-down designs start ephemeral), but
// nothing ties it to code: say so.
export async function commitWarnings(id: string): Promise<string[]> {
  const n = (await query<{ n: number }>("SELECT count(*)::int AS n FROM contour_change_set_ref WHERE change_set_id::text = $1", [id])).rows[0].n;
  return n ? [] : ["No git branch is registered for this Change Set; it cannot become implemented by a merge. Use link_change_set_branch."];
}

// ---------------------------------------------------------------------------
// Resolve Effective Set
// ---------------------------------------------------------------------------
// What binds one element — the Requirements and Guardrails in its effective set, each with its
// provenance (direct, via a Bundle, inherited from a container, from the Actor it serves). Read-only.
// With a draft Change Set named, the set is read over the draft applied (and rolled back).
export async function resolveEffectiveSet(elementId: string, changeSetId?: string | null) {
  const el = (await query<{ id: string; name: string; element_type: string; system_id: string | null }>(
    "SELECT id, name, element_type, system_id FROM contour_element WHERE id::text = $1", [elementId])).rows[0];
  if (!el) throw new NotFound(`No element has id ${elementId}`);
  const systemId = el.element_type === ElementType.System ? el.id : el.system_id!;
  const read = async () => {
    const m = await loadEffectiveModel(systemId);
    return computeEffective(m).get(el.id) ?? { requirements: [], guardrails: [] };
  };
  const set = changeSetId ? await withDraftApplied(changeSetId, read) : await read();
  return { element: { id: el.id, name: el.name, elementType: el.element_type, systemId }, ...set };
}
