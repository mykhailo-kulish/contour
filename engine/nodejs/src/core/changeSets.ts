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
  NotFound, OutsideChangeSetSystem, StillReferenced, VersionConflict, type MovedTarget,
} from "./errors.js";
import { checkModel } from "./checkModel.js";
import { diffBodies, diffElementMeta, type Change } from "./diff.js";
import {
  DEF_TABLE, definitionImpact, deleteDefinitionTx, deleteElementTx, lockElementWrites, storeDefinitionTx,
  storeElementTx, summarize, type DefKind, type ImpactEntry, type VersionRow,
} from "./service.js";

export type ChangeSetStatus = "draft" | "committed" | "implemented" | "abandoned";
export type TargetKind = "Element" | DefKind;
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
  if (!["Element", "Requirement", "Guardrail"].includes(req.targetKind)) throw new Error(`Unknown target kind '${req.targetKind}'.`);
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
    const { table } = DEF_TABLE[req.targetKind];
    if (req.operation === "store" && (typeof payload.name !== "string" || typeof payload.description !== "string"))
      throw new Error("A definition store needs payload.name and payload.description.");
    let live: { id: string; version: number; name: string } | undefined;
    if (req.id) live = (await query<{ id: string; version: number; name: string }>(
      `SELECT id, version, name FROM ${table} WHERE id::text = $1`, [req.id])).rows[0];
    else if (typeof payload.name === "string") live = (await query<{ id: string; version: number; name: string }>(
      `SELECT id, version, name FROM ${table} WHERE name = $1`, [payload.name])).rows[0];
    targetId = req.id || live?.id || (req.operation === "store" ? randomUUID() : "");
    if (!targetId) throw new VersionConflict(0, `No ${req.targetKind} named '${payload.name}' exists to delete.`);
    if (req.operation === "delete" && !payload.name) payload.name = live?.name;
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
  return sets.map((cs) => ({
    changeSet: dto(cs),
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
function definitionChanges(kind: DefKind, from: { name: string | null; description: string } | null,
  to: { name: string | null; description: string } | null): Change[] {
  const what = kind === "Requirement" ? "obligation" : "boundary";
  if (!from && to) return [{ field: "definition", kind: "added", value: to.description,
    implication: `New ${kind} — a new ${what}; it binds the elements that reference it.` }];
  if (from && !to) return [{ field: "definition", kind: "removed", value: from.description,
    implication: `${kind} removed — no element may still reference it.` }];
  const out: Change[] = [];
  if (from && to && from.name != null && to.name != null && from.name !== to.name) out.push({
    field: "name", kind: "changed", value: to.name,
    implication: `Renamed from '${from.name}' — elements reference definitions by name; each one naming '${from.name}' must be updated.` });
  if (from && to && from.description !== to.description) out.push({
    field: "description", kind: "changed", value: to.description,
    implication: `The ${what} changed for every element that references it (see impact) — re-grade each against the new wording; their records did not change.` });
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
  const changedDefs: { kind: DefKind; names: string[] }[] = [];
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
      const kind = s.target_kind as DefKind;
      const cur = (await query<{ name: string; description: string }>(
        `SELECT name, description FROM ${DEF_TABLE[kind].table} WHERE id = $1`, [s.target_id])).rows[0] ?? null;
      const to = s.operation === "delete" ? null : { name: String(p.name), description: String(p.description) };
      const name = String(p.name ?? cur?.name ?? s.target_id);
      out.push({ targetKind: kind, id: s.target_id, name, operation: s.operation, changes: definitionChanges(kind, cur, to) });
      changedDefs.push({ kind, names: [cur?.name, to?.name].filter((n): n is string => !!n) });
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
    definition_id: string; kind: DefKind; version: number; name: string | null; description: string; deleted: boolean;
  }>(
    `SELECT definition_id, kind, version, name, description, deleted FROM contour_definition_version
     WHERE change_set_id = $1 ORDER BY definition_id, version`, [cs.id])).rows;
  const changedDefs: { kind: DefKind; names: string[] }[] = [];
  const defIds = [...new Set(defTagged.map((d) => d.definition_id))];
  for (const defId of defIds) {
    const vs = defTagged.filter((d) => d.definition_id === defId);
    const last = vs[vs.length - 1];
    const prev = (await query<{ name: string | null; description: string; deleted: boolean }>(
      "SELECT name, description, deleted FROM contour_definition_version WHERE definition_id = $1 AND version = $2",
      [defId, vs[0].version - 1])).rows[0];
    const from = prev && !prev.deleted ? prev : null;
    const to = last.deleted ? null : last;
    out.push({
      targetKind: last.kind, id: defId, name: last.name ?? prev?.name ?? defId, operation: last.deleted ? "delete" : "store",
      changes: definitionChanges(last.kind, from, to),
    });
    changedDefs.push({ kind: last.kind, names: [prev?.name, last.name].filter((n): n is string => !!n) });
  }
  return { changeSet: dto(cs), draft: false, changes: out, impact: await impactOf(changedDefs) };
}

// Definition Change Shows Its Impact: every element, in every System, naming a changed definition.
async function impactOf(defs: { kind: DefKind; names: string[] }[]): Promise<ImpactEntry[]> {
  const seen = new Map<string, ImpactEntry>();
  for (const d of defs) {
    if (!d.names.length) continue;
    for (const e of await definitionImpact(DEF_TABLE[d.kind].field, [...new Set(d.names)])) seen.set(e.id, e);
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
    const table = s.target_kind === "Element" ? "contour_element" : DEF_TABLE[s.target_kind as DefKind].table;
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

  const defs = staged.filter((s) => s.target_kind !== "Element");
  const els = staged.filter((s) => s.target_kind === "Element");
  const ordered = [
    ...defs.filter((d) => d.operation === "store"),
    ...els.filter((s) => s.operation === "store").sort((a, b) =>
      STORE_ORDER.indexOf(String(a.payload?.elementType)) - STORE_ORDER.indexOf(String(b.payload?.elementType))
      || Number(a.seq) - Number(b.seq)),
    ...els.filter((e) => e.operation === "delete"),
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
    const k = s.target_kind as DefKind;
    if (s.operation === "delete") await deleteDefinitionTx(c, DEF_TABLE[k].table, k, DEF_TABLE[k].field, String(p.name), prov(s));
    else await storeDefinitionTx(c, DEF_TABLE[k].table, k, s.target_id, String(p.name), String(p.description), prov(s));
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
  if (!diff.draft) return { ...diff, wouldCommit: null, moved: [], rejected: [], contradictions: [], gaps: [] };
  let report: ApplyReport | null = null;
  try {
    await withTransaction(async (c) => {
      await lockElementWrites(c);
      const cs = await loadChangeSet(c, id);
      report = await applyStaged(c, cs, await stagedOf(c, cs.id), { stopAtFirst: false });
      throw new PreviewRollback();
    });
  } catch (e) {
    if (!(e instanceof PreviewRollback)) throw e;
  }
  const r = report as unknown as ApplyReport;
  return {
    ...diff,
    wouldCommit: !r.moved.length && !r.rejected.length && !r.introduced.length,
    moved: r.moved, rejected: r.rejected, contradictions: r.introduced, gaps: r.opened,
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

export async function markChangeSetImplemented(id: string, revision?: string | null): Promise<ChangeSet> {
  return withTransaction(async (c) => {
    const cs = await loadChangeSet(c, id, true);
    if (cs.status !== "committed") throw new NotCommitted(cs.status);
    return dto((await c.query<ChangeSetRow>(
      `UPDATE contour_change_set SET status = 'implemented', implemented_at = now(), revision = $2
       WHERE id = $1 RETURNING *`, [cs.id, revision?.trim() || null])).rows[0]);
  });
}
