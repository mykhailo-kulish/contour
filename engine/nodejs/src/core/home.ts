// View System Home: one System at a glance. Reads, composes, stores nothing.
//
// Verdict and findings come from Check Model (or, with a draft Change Set selected, from what
// committing it would do). Each finding keeps the checker's top-down and bottom-up next steps; the
// elements a finding touches are the System's own elements the finding names. Complete is the
// elements no finding names. Unused Bundles are this System's Bundles no element of it names. Baselines are
// what the engine records per Component, never a verification. Only this System's own Components,
// findings and Change Sets are listed; other Systems appear only as Connected Systems.
import { query } from "./db.js";
import { checkModel } from "./checkModel.js";
import { loadEffectiveModel, names } from "./effective.js";
import * as cs from "./changeSets.js";
import { exportGraph } from "./render.js";
import * as svc from "./service.js";
import { NoSuchChangeSet } from "./errors.js";

export interface Touched { kind: "element" | "bundle"; id: string; name: string; type: string }
export interface QueueItem {
  kind: "wrong" | "gap"; rule: string; finding: string; topDown?: string; bottomUp?: string; affects: Touched[];
}
export interface Home {
  system: { id: string; name: string };
  verdict: string;
  counts: { wrong: number; gaps: number; complete: number; total: number; unusedBundles: number };
  queue: QueueItem[];
  changeSets: { active: Array<{ id: string; title: string; status: string; openedBy: string | null; openedAt: Date; staged: number }>; recent: Array<{ id: string; title: string; status: string; openedBy: string | null; openedAt: Date }> };
  baselines: Array<{ componentId: string; component: string; repository: string | null; revision: string | null; updatedAt: Date | null }>;
  connected: Array<{ id: string; name: string; relation: "depends on" | "used by"; halfOpen: boolean; wrong: number; gaps: number }>;
  draft: { id: string; title: string } | null;
}

const quoted = (s: string): string[] => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1]);

export async function systemHome(systemId: string, changeSetId?: string | null): Promise<Home> {
  const sys = (await svc.summarize([systemId])).get(systemId);
  if (!sys || sys.elementType !== "System") throw new (await import("./errors.js")).NotFound(`No System has id ${systemId}`);

  // The verdict: the current model, or what a selected draft would make of it.
  let contradictions: Array<{ rule: string; finding: string }>;
  let gaps: Array<{ rule: string; finding: string; topDown?: string; bottomUp?: string }>;
  let draft: Home["draft"] = null;
  if (changeSetId) {
    const s = await cs.changeSetSummary(changeSetId).catch(() => { throw new NoSuchChangeSet(); });
    if (s.status === "draft" && s.systemId === systemId) {
      const p = await cs.previewChangeSet(changeSetId);
      contradictions = [
        ...p.moved.map((m) => ({ rule: "baseline moved", finding: `${m.name} changed since it was staged (v${m.baseVersion} → v${m.currentVersion}).` })),
        ...p.rejected.map((r) => ({ rule: "rejected", finding: r })),
        ...p.contradictions,
      ];
      gaps = p.gaps;
      draft = { id: s.id, title: s.title };
    } else ({ contradictions, gaps } = await checkModel(systemId));
  } else ({ contradictions, gaps } = await checkModel(systemId));

  const m = await loadEffectiveModel(systemId);
  const own = m.elements.filter((e) => e.id !== systemId);
  const byName = new Map(own.map((e) => [e.name, e]));
  const ownBundles = [...m.bundles.values()].filter((b) => b.systemId === systemId);
  const bundleByName = new Map(ownBundles.map((b) => [b.name, b]));
  const touched = (text: string): Touched[] => {
    const out: Touched[] = [];
    for (const n of new Set(quoted(text))) {
      const e = byName.get(n);
      if (e) out.push({ kind: "element", id: e.id, name: e.name, type: e.type });
      else if (bundleByName.has(n)) { const b = bundleByName.get(n)!; out.push({ kind: "bundle", id: b.id, name: b.name, type: "Bundle" }); }
    }
    return out;
  };

  // Unused Bundles: this System's own, named by no element of it.
  const named = new Set(m.elements.flatMap((e) => names(e.body.bundles)));
  const included = new Set(ownBundles.flatMap((b) => b.includes.map((i) => m.bundles.get(i)?.name ?? "")));
  const unused = ownBundles.filter((b) => !named.has(b.name) && !included.has(b.name));

  const queue: QueueItem[] = [
    ...contradictions.map((c): QueueItem => ({ kind: "wrong", rule: c.rule, finding: c.finding, affects: touched(c.finding) })),
    ...gaps.map((g): QueueItem => ({ kind: "gap", rule: g.rule, finding: g.finding, topDown: g.topDown, bottomUp: g.bottomUp, affects: touched(g.finding) })),
    ...unused.map((b): QueueItem => ({
      kind: "gap", rule: "Bundle applied by nothing", finding: `No element names Bundle '${b.name}', so none of its rules apply.`,
      topDown: `apply '${b.name}' from an element's Bundles field`, bottomUp: `delete '${b.name}' if the code never needed it`,
      affects: [{ kind: "bundle", id: b.id, name: b.name, type: "Bundle" }],
    })),
  ].sort((a, b) => (a.kind === b.kind ? b.affects.length - a.affects.length : a.kind === "wrong" ? -1 : 1));

  const flagged = new Set(queue.flatMap((q) => q.affects.filter((a) => a.kind === "element").map((a) => a.id)));
  const complete = own.filter((e) => !flagged.has(e.id)).length;
  const counts = { wrong: contradictions.length, gaps: gaps.length + unused.length, complete, total: own.length, unusedBundles: unused.length };
  const verdict = counts.wrong
    ? `The model contradicts itself in ${counts.wrong} place${counts.wrong === 1 ? "" : "s"}; fix ${counts.wrong === 1 ? "it" : "them"} first.`
    : counts.gaps
      ? `The model is consistent, with ${counts.gaps} thing${counts.gaps === 1 ? "" : "s"} still to fill in.`
      : "The model is complete and consistent.";

  // Change Sets of this System: the open ones, and the most recent others.
  const all = await cs.listChangeSets(systemId);
  const staged = new Map(all.map((x) => [x.changeSet.id, x.targets.length]));
  const row = (x: (typeof all)[number]) => ({ id: x.changeSet.id, title: x.changeSet.title, status: x.changeSet.status, openedBy: x.changeSet.openedBy, openedAt: x.changeSet.openedAt });
  const changeSets = {
    active: all.filter((x) => x.changeSet.status === "draft").map((x) => ({ ...row(x), staged: staged.get(x.changeSet.id) ?? 0 })),
    recent: all.slice(0, 5).map(row),
  };

  // Component baselines: what the engine records, per Component of this System.
  const baselines = await cs.getComponentBaselines(systemId);
  const comps = own.filter((e) => e.type === "Component");
  const baselineRows = comps.map((c) => {
    const b = baselines.find((x) => x.componentId === c.id);
    return { componentId: c.id, component: c.name, repository: b?.repository ?? null, revision: b?.revision ?? null, updatedAt: b?.updatedAt ?? null };
  });

  // Connected Systems: from the systems dependency view, only edges touching this System.
  const graph = await exportGraph(systemId, "systems" as never) as { nodes: Array<{ id: string; name?: string; label?: string }>; edges: Array<{ from: string; to: string }> };
  const nodeName = new Map(graph.nodes.map((n) => [n.id, n.name ?? n.label ?? n.id]));
  const links = new Map<string, "depends on" | "used by">();
  for (const e of graph.edges) {
    if (e.from === systemId && e.to !== systemId) links.set(e.to, "depends on");
    else if (e.to === systemId && e.from !== systemId && !links.has(e.from)) links.set(e.from, "used by");
  }
  const connected: Home["connected"] = [];
  for (const [id, relation] of links) {
    const hc = (await checkModel(id).catch(() => ({ contradictions: [], gaps: [] })));
    const comps2 = (await query<{ n: number }>("SELECT count(*)::int AS n FROM contour_element WHERE system_id = $1 AND element_type = 'Component'", [id])).rows[0].n;
    connected.push({ id, name: nodeName.get(id) ?? id, relation, halfOpen: comps2 === 0, wrong: hc.contradictions.length, gaps: hc.gaps.length });
  }

  return { system: { id: systemId, name: sys.name }, verdict, counts, queue, changeSets, baselines: baselineRows, connected, draft };
}
