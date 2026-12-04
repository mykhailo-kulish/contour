// Export Graph in history mode — the same projection, marked with one Change Set's delta
// (Requirements: Diagram Shows A Change Set's Delta, Change Marks Derive From Recorded Versions).
//
// Marks are stored-state facts, never inferred: for a committed Change Set they come from the
// versions it wrote (contour_element_version rows tagged with it) and the version before each; for
// a draft, the staged changes are applied exactly as Commit would, in a transaction that is always
// rolled back (withDraftApplied), which tags the versions the same way — so one computation serves
// both. Elements and relationships the Change Set removed are put back into the graph from their
// recorded versions, marked removed. Colour and line style are the consumer's (Graph Carries
// Contour Semantics); the graph only says added / removed / changed.
import { query } from "./db.js";
import { ElementType } from "./contour.js";
import { NoSuchChangeSet, NotFound, NotADraft } from "./errors.js";
import { exportGraph, type GraphView, type Graph, type GraphEdge, type GraphNode } from "./render.js";
import { summarize, type VersionRow } from "./service.js";
import { withDraftApplied } from "./changeSets.js";

export type ChangeMark = "added" | "removed" | "changed";

export interface MarkedGraph extends Graph {
  nodes: (GraphNode & { change?: ChangeMark })[];
  edges: (GraphEdge & { change?: "added" | "removed" })[];
  changeSet?: { id: string; title: string; status: string };
  // Committed Change Sets only: how many elements it touched have changed (or gone) since.
  movedSince?: number;
}

export interface NodeMark { change: ChangeMark; name: string; elementType: string; systemId: string | null }
interface EdgeMark { from: string; to: string; verb: string; change: "added" | "removed" }
export interface Marks { nodes: Map<string, NodeMark>; edges: EdgeMark[]; movedSince: number }

const edgeKey = (from: string, to: string, verb: string) => `${from}\u0000${to}\u0000${verb}`;
type Rel = { verb: string; toElementId: string };

// The Change Set's delta, from the versions tagged with it. Reads through query(), so inside
// withDraftApplied it sees the applied-but-uncommitted draft.
// `nodesOnly` skips the per-removal search for incoming relationships (a tree needs node marks only).
export async function changeMarks(changeSetId: string, committed: boolean, nodesOnly = false): Promise<Marks> {
  const tagged = (await query<VersionRow & { change_set_id: string }>(
    "SELECT * FROM contour_element_version WHERE change_set_id = $1 ORDER BY element_id, version", [changeSetId])).rows;
  const byEl = new Map<string, VersionRow[]>();
  for (const v of tagged) byEl.set(v.element_id, [...(byEl.get(v.element_id) ?? []), v]);

  const nodes = new Map<string, NodeMark>();
  const edges: EdgeMark[] = [];
  const removedAt = new Map<string, VersionRow>(); // removed element -> its removal version
  let movedSince = 0;

  const ids = [...byEl.keys()];
  const live = new Map((ids.length ? (await query<{ id: string; version: number }>(
    "SELECT id, version FROM contour_element WHERE id = ANY($1::uuid[])", [ids])).rows : []).map((r) => [r.id, r.version]));

  for (const [elId, vs] of byEl) {
    const first = vs[0], last = vs[vs.length - 1];
    const prev = (await query<VersionRow>(
      "SELECT * FROM contour_element_version WHERE element_id = $1 AND version = $2", [elId, first.version - 1])).rows[0];
    const existedBefore = !!prev && !prev.deleted;
    const existsAfter = !last.deleted;
    const name = last.name ?? prev?.name ?? "";
    const elementType = last.element_type ?? prev?.element_type ?? "";
    const systemId = last.name != null ? last.system_id : prev?.system_id ?? null;

    if (committed) {
      const now = live.get(elId);
      if (existsAfter ? now !== last.version : now !== undefined) movedSince++;
    }

    let change: ChangeMark | null = null;
    if (!existedBefore && existsAfter) change = "added";
    else if (existedBefore && !existsAfter) change = "removed";
    else if (existedBefore && existsAfter) {
      // Changed means the element itself changed (its record, name or System); a dependent that
      // only gained or lost a relationship shows that on the edge, not as a changed element.
      const same = JSON.stringify(prev!.body) === JSON.stringify(last.body)
        && (prev!.name == null || prev!.name === last.name) && (prev!.name == null || prev!.system_id === last.system_id);
      if (!same) change = "changed";
    }
    if (change) nodes.set(elId, { change, name, elementType, systemId });
    if (change === "removed") removedAt.set(elId, last);

    // Relationships before and after; a version recorded before relationships were kept (null)
    // is unknown, so nothing is marked for it rather than everything.
    const before: Rel[] | null = existedBefore ? prev!.relationships : [];
    const after: Rel[] | null = existsAfter ? last.relationships : [];
    if (before === null || after === null) continue;
    const bk = new Set(before.map((r) => edgeKey(elId, r.toElementId, r.verb)));
    const ak = new Set(after.map((r) => edgeKey(elId, r.toElementId, r.verb)));
    for (const r of after) if (!bk.has(edgeKey(elId, r.toElementId, r.verb))) edges.push({ from: elId, to: r.toElementId, verb: r.verb, change: "added" });
    for (const r of before) if (!ak.has(edgeKey(elId, r.toElementId, r.verb))) edges.push({ from: elId, to: r.toElementId, verb: r.verb, change: "removed" });
  }

  // Incoming relationships lost with a removal: the element that held one was not re-stored, so
  // its last version before the removal is what shows it.
  for (const [rid, removal] of nodesOnly ? [] : removedAt) {
    const holders = (await query<{ element_id: string }>(
      `SELECT DISTINCT element_id FROM contour_element_version
       WHERE element_id <> $1 AND relationships @> jsonb_build_array(jsonb_build_object('toElementId', $1::text))`,
      [rid])).rows.map((r) => r.element_id).filter((h) => !byEl.has(h));
    for (const h of holders) {
      const row = (await query<VersionRow>(
        `SELECT * FROM contour_element_version WHERE element_id = $1 AND authored_at <= $2
           AND change_set_id IS DISTINCT FROM $3 ORDER BY version DESC LIMIT 1`,
        [h, removal.authored_at, changeSetId])).rows[0];
      if (!row || row.deleted) continue;
      for (const r of row.relationships ?? []) {
        if (r.toElementId === rid) edges.push({ from: h, to: rid, verb: r.verb, change: "removed" });
      }
    }
  }
  return { nodes, edges, movedSince };
}

// Mark the projection and put back what the Change Set removed where it touches it.
async function applyMarks(graph: Graph, marks: Marks, focus: { id: string; elementType: string; systemId: string | null }): Promise<MarkedGraph> {
  const nodes: MarkedGraph["nodes"] = graph.nodes.map((n) => {
    const m = marks.nodes.get(n.id);
    return m && m.change !== "removed" ? { ...n, change: m.change } : { ...n };
  });
  const present = new Set(nodes.map((n) => n.id));
  const addedEdges = new Set(marks.edges.filter((e) => e.change === "added").map((e) => edgeKey(e.from, e.to, e.verb)));
  const edges: MarkedGraph["edges"] = graph.edges.map((e) =>
    addedEdges.has(edgeKey(e.from, e.to, e.verb)) ? { ...e, change: "added" as const } : { ...e });

  const removedEdges = marks.edges.filter((e) => e.change === "removed");
  const focusIsSystem = focus.elementType === ElementType.System;
  const focusRemoved = marks.nodes.get(focus.id)?.change === "removed";

  // Which removed elements belong in this picture: the focus itself; for a System's graph, its
  // own elements; otherwise those a removed relationship links to something in the picture.
  const bring = new Set<string>();
  for (const [id, m] of marks.nodes) {
    if (m.change !== "removed" || present.has(id)) continue;
    if (id === focus.id) bring.add(id);
    else if (focusIsSystem && (m.systemId === focus.id)) bring.add(id);
    else if (removedEdges.some((e) => (e.from === id && present.has(e.to)) || (e.to === id && present.has(e.from)))) bring.add(id);
  }
  for (const id of bring) {
    const m = marks.nodes.get(id)!;
    nodes.push({ id, elementType: m.elementType, name: m.name, systemId: m.systemId, change: "removed" });
    present.add(id);
  }
  // A removed relationship from (or to) something in the picture whose other end still exists but
  // is no longer in the projection — e.g. a step removed from a Function, so the Function View no
  // longer reaches its target: put that end back as unmarked context, so the removed relationship
  // can be drawn (the element itself was not removed, only the relationship to it).
  const strays = [...new Set(removedEdges.flatMap((e) =>
    present.has(e.from) && !present.has(e.to) ? [e.to] : present.has(e.to) && !present.has(e.from) ? [e.from] : []))]
    .filter((x) => marks.nodes.get(x)?.change !== "removed");
  if (strays.length) {
    const names = await summarize(strays);
    for (const x of strays) {
      const s = names.get(x); if (!s) continue;
      const m = marks.nodes.get(x);
      nodes.push({ id: x, elementType: s.elementType, name: s.name, systemId: s.systemId, ...(m ? { change: m.change } : {}) });
      present.add(x);
    }
  }
  // A removed focus has no projection left: show what it was linked to, as context.
  if (focusRemoved) {
    const ends = [...new Set(removedEdges.flatMap((e) => (e.from === focus.id ? [e.to] : e.to === focus.id ? [e.from] : [])))]
      .filter((x) => !present.has(x));
    const names = await summarize(ends);
    for (const x of ends) {
      const s = names.get(x); if (!s) continue;
      const m = marks.nodes.get(x);
      nodes.push({ id: x, elementType: s.elementType, name: s.name, systemId: s.systemId, ...(m ? { change: m.change } : {}) });
      present.add(x);
    }
  }
  const have = new Set(edges.map((e) => edgeKey(e.from, e.to, e.verb)));
  for (const e of removedEdges) {
    if (!present.has(e.from) || !present.has(e.to) || have.has(edgeKey(e.from, e.to, e.verb))) continue;
    edges.push({ from: e.from, to: e.to, verb: e.verb, label: e.verb, change: "removed" });
    have.add(edgeKey(e.from, e.to, e.verb));
  }
  return { nodes, edges };
}

async function focusOf(id: string, marks: Marks): Promise<{ id: string; elementType: string; systemId: string | null }> {
  const row = (await query<{ id: string; element_type: string; system_id: string | null }>(
    "SELECT id, element_type, system_id FROM contour_element WHERE id::text = $1", [id])).rows[0];
  if (row) return { id: row.id, elementType: row.element_type, systemId: row.system_id };
  const m = marks.nodes.get(id);
  if (m) return { id, elementType: m.elementType, systemId: m.systemId };
  throw new NotFound(`No element has id ${id}`);
}

async function projectAndMark(id: string, changeSetId: string, committed: boolean): Promise<MarkedGraph> {
  const marks = await changeMarks(changeSetId, committed);
  const focus = await focusOf(id, marks);
  let graph: Graph = { nodes: [], edges: [] };
  try { graph = await exportGraph(id); }
  catch (e) { if (!(e instanceof NotFound) || marks.nodes.get(id)?.change !== "removed") throw e; }
  const marked = await applyMarks(graph, marks, focus);
  return committed ? { ...marked, movedSince: marks.movedSince } : marked;
}

// Export Graph with a Change Set: the projection of `id`, marked with that Change Set's delta.
export async function exportGraphWithChanges(id: string, changeSetId: string, view: GraphView = "functions"): Promise<MarkedGraph> {
  const cs = (await query<{ id: string; title: string; status: string }>(
    "SELECT id, title, status FROM contour_change_set WHERE id::text = $1", [changeSetId])).rows[0];
  if (!cs) throw new NoSuchChangeSet(`No Change Set has id ${changeSetId}`);
  const summary = { id: cs.id, title: cs.title, status: cs.status };
  // A dependency view is built over the merged (draft) or current state, with no change marks.
  if (view !== "functions") {
    if (cs.status !== "draft") return { ...(await exportGraph(id, view)), changeSet: summary };
    try {
      return { ...(await withDraftApplied(cs.id, () => exportGraph(id, view))), changeSet: summary };
    } catch (e) {
      if (!(e instanceof NotADraft)) throw e;
      return exportGraphWithChanges(id, changeSetId, view);
    }
  }
  if (cs.status === "draft") {
    try {
      return { ...(await withDraftApplied(cs.id, () => projectAndMark(id, cs.id, false))), changeSet: summary };
    } catch (e) {
      // Committed or abandoned between the two reads: show it as it now is.
      if (!(e instanceof NotADraft)) throw e;
      return exportGraphWithChanges(id, changeSetId);
    }
  }
  // An abandoned Change Set wrote nothing, so it marks nothing.
  return { ...(await projectAndMark(id, cs.id, true)), changeSet: summary };
}
