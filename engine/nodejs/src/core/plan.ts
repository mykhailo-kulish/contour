// Scope Change and Check Plan: a planned change held against the record. Both read, and store nothing.
//
// Scope Change answers what a change to some elements can disturb and what binds it. Check Plan takes
// what a plan says (the elements, rules and specs it names) and reports where the record disagrees.
// Plans come from any planning tool; skills/contour-check.py reads OpenSpec's files into this shape and
// makes the same check on a YAML record. Keep the two in step.
import { query } from "./db.js";
import { ElementType, Verb, isUuid } from "./contour.js";
import { computeEffective, loadEffectiveModel, type DefKind, type EffEntry, type Effective, type EffectiveModel } from "./effective.js";
import { stepReferences } from "./references.js";
import { NoSuchChangeSet, NotFound, OutsideChangeSetSystem } from "./errors.js";
import * as cs from "./changeSets.js";

export interface ScopedElement {
  id: string; name: string; elementType: string; systemId: string;
  requirements: EffEntry[]; guardrails: EffEntry[];
}
export interface AffectedElement extends ScopedElement { because: string[] }
export interface ChangeScope { touched: ScopedElement[]; affected: AffectedElement[]; unknown: string[] }

// `new`: not in the record until the record change is in. `removed`: gone once it is in.
export type Mark = "new" | "removed";
export interface PlanElement { name: string; elementType?: string; mark?: Mark }
export interface PlanRule { kind: DefKind; name: string; binds?: string[]; mark?: Mark } // no binds: every element of the plan
export interface Plan {
  touched: PlanElement[];
  affected?: PlanElement[];
  rules?: PlanRule[];
  specs?: { requirement: string; function?: string }[];
  changesRecord?: boolean;
}
export interface PlanReport {
  ok: boolean;
  problems: string[]; // the plan and the record disagree
  pending: string[];  // true once the record change is in
  notListed: { name: string; elementType: string; because: string[] }[]; // affected, but not in the plan
  changeSet: { id: string; title: string; status: string } | null;
}

interface Loaded { m: EffectiveModel; eff: Map<string, Effective> }
async function load(systemId: string): Promise<Loaded> {
  if (!isUuid(systemId)) throw new NotFound(`No System has id ${systemId}`);
  const m = await loadEffectiveModel(systemId);
  if (!m.elements.some((e) => e.id === systemId && e.type === ElementType.System)) throw new NotFound(`No System has id ${systemId}`);
  return { m, eff: computeEffective(m) };
}

const READS: Record<string, string> = {
  [Verb.calls]: "calls", [Verb.uses]: "uses", [Verb.exposes]: "exposes", [Verb.consumes]: "consumes",
  [Verb.produces]: "produces", [Verb.reads]: "reads", [Verb.modifies]: "modifies", [Verb.dependsOn]: "depends on",
};

// Every text in an Interface's contract (its `exposes` values, never the Function names that key them).
function texts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(texts);
  return v && typeof v === "object" ? Object.values(v).flatMap(texts) : [];
}
const mentions = (text: string, name: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}_])`, "u").test(text);

// One step outward from the touched elements, in any System: who calls, uses, exposes, reads, modifies,
// produces, consumes or depends on them; the Interfaces whose contract names a touched Data Object; who
// uses a touched Interface; and what a touched Component contains. Actors are callers, not things to
// check, so they are left to the Interfaces that serve them.
async function affectedBy(m: EffectiveModel, touched: Set<string>): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const put = (id: string, why: string) => {
    if (touched.has(id)) return;
    const list = out.get(id) ?? out.set(id, []).get(id)!;
    if (!list.includes(why)) list.push(why);
  };
  const byId = new Map(m.elements.map((e) => [e.id, e]));
  const incoming = (await query<{ from_id: string; to_id: string; verb: string; from_type: string }>(
    `SELECT r.from_element_id AS from_id, r.to_element_id AS to_id, r.verb, f.element_type AS from_type
     FROM contour_relationship r JOIN contour_element f ON f.id = r.from_element_id
     WHERE r.to_element_id = ANY($1::uuid[]) AND f.element_type IN ('Function', 'Interface', 'Component')
     ORDER BY f.name, r.verb`, [[...touched]])).rows;
  for (const r of incoming) {
    if (r.from_type === ElementType.Component && r.verb !== Verb.dependsOn) continue; // containment
    if (READS[r.verb]) put(r.from_id, `${READS[r.verb]} ${byId.get(r.to_id)!.name}`);
  }
  for (const r of m.rels) {
    const from = byId.get(r.from);
    if (touched.has(r.from) && from?.type === ElementType.Component) put(r.to, `contained in ${from.name}`);
  }
  for (const id of touched) {
    const t = byId.get(id)!;
    if (t.type === ElementType.DataObject) {
      for (const i of m.elements) {
        const ex = i.type === ElementType.Interface ? i.body.exposes : null;
        if (ex && typeof ex === "object" && !Array.isArray(ex) && texts(ex).some((x) => mentions(x, t.name))) put(i.id, `its contract names ${t.name}`);
      }
    }
    if (t.type === ElementType.Interface) {
      const users = (await query<{ id: string; body: Record<string, unknown> }>(
        `SELECT DISTINCT f.id, rec.body FROM contour_relationship x
         JOIN contour_relationship u ON u.to_element_id = x.to_element_id AND u.verb = 'uses'
         JOIN contour_element f ON f.id = u.from_element_id AND f.element_type = 'Function'
         JOIN contour_record rec ON rec.element_id = f.id
         WHERE x.from_element_id = $1 AND x.verb = 'exposes'`, [id])).rows;
      for (const u of users) {
        if (stepReferences(u.body).some((s) => s.verb === Verb.uses && s.target.split("/")[0].trim() === t.name)) put(u.id, `uses ${t.name}`);
      }
    }
  }
  return out;
}

async function scopeOf(l: Loaded, names: string[]): Promise<ChangeScope> {
  const byName = new Map(l.m.elements.map((e) => [e.name, e]));
  const wanted = [...new Set(names)];
  const touched = new Set(wanted.flatMap((n) => byName.get(n)?.id ?? []));
  const affected = await affectedBy(l.m, touched);

  // Elements of other Systems are bound by their own System's rules.
  const home = new Map((await query<{ id: string; home: string }>(
    "SELECT id, COALESCE(system_id, id) AS home FROM contour_element WHERE id = ANY($1::uuid[])", [[...affected.keys()]])).rows.map((r) => [r.id, r.home]));
  const loaded = new Map<string, Loaded>([[l.m.systemId, l]]);
  for (const s of new Set(home.values())) if (!loaded.has(s)) loaded.set(s, await load(s));
  const view = (id: string, systemId: string): ScopedElement => {
    const { m, eff } = loaded.get(systemId)!;
    const e = m.elements.find((x) => x.id === id)!;
    return { id, name: e.name, elementType: e.type, systemId, ...eff.get(id)! };
  };
  return {
    touched: [...touched].map((id) => view(id, l.m.systemId)),
    affected: [...affected].map(([id, because]) => ({ ...view(id, home.get(id)!), because })),
    unknown: wanted.filter((n) => !byName.has(n)),
  };
}

// The Change Set a read goes through: a draft is read applied, any other as the current record.
async function through<T>(systemId: string, changeSetId: string | null | undefined, fn: (set: cs.ChangeSet | null) => Promise<T>): Promise<T> {
  if (!changeSetId) return fn(null);
  const set = await cs.changeSetSummary(changeSetId).catch((e) => { throw e instanceof NotFound ? new NoSuchChangeSet() : e; });
  if (set.systemId !== systemId) throw new OutsideChangeSetSystem(`Change Set '${set.title}' belongs to another System.`);
  return set.status === "draft" ? cs.withDraftApplied(changeSetId, () => fn(set)) : fn(set);
}

export async function scopeChange(systemId: string, elements: string[], changeSetId?: string | null): Promise<ChangeScope> {
  return through(systemId, changeSetId, async () => scopeOf(await load(systemId), elements));
}

// With `committed`, the record change must be in: whatever is pending is a problem, and so is a Change
// Set still in draft. Ask for it before code is merged.
export async function checkPlan(
  systemId: string, plan: Plan, opts: { changeSetId?: string | null; committed?: boolean } = {},
): Promise<PlanReport> {
  const report = await through(systemId, opts.changeSetId, async (set) => comparePlan(await load(systemId), plan, set));
  if (report.changeSet?.status === "draft") {
    const p = await cs.previewChangeSet(opts.changeSetId!);
    for (const m of p.moved) report.problems.push(`The record change would be refused: ${m.name} changed since it was staged.`);
    for (const r of p.rejected) report.problems.push(`The record change would be refused: ${r}`);
    for (const c of p.contradictions) report.problems.push(`The record change would be refused: ${c.finding}`);
    report.pending.push(`Change Set '${report.changeSet.title}' is a draft: it is not approved and committed yet.`);
  } else if (report.changeSet?.status === "abandoned") {
    report.problems.push(`Change Set '${report.changeSet.title}' was abandoned.`);
  } else if (!report.changeSet && plan.changesRecord) {
    report.pending.push("The plan changes the record but names no Change Set.");
  }
  if (opts.committed) report.problems.push(...report.pending.splice(0));
  report.ok = report.problems.length === 0;
  return report;
}

async function comparePlan(l: Loaded, plan: Plan, set: cs.ChangeSet | null): Promise<PlanReport> {
  const problems: string[] = [], pending: string[] = [];
  const byName = new Map(l.m.elements.map((e) => [e.name, e]));
  const listed = new Map([...(plan.affected ?? []), ...plan.touched].map((e) => [e.name, e]));
  if (!plan.touched.length) problems.push("The plan touches no element.");

  const present = new Set<string>();
  for (const e of listed.values()) {
    const found = byName.get(e.name);
    if (found && e.elementType && found.type !== e.elementType) problems.push(`'${e.name}' is a ${found.type} in the record, not a ${e.elementType}.`);
    else if (found && e.mark === "removed") pending.push(`${found.type} '${e.name}' is still in the record.`);
    else if (found) present.add(e.name);
    else if (e.mark === "new") pending.push(`${e.elementType ?? "Element"} '${e.name}' is not in the record yet.`);
    else if (e.mark !== "removed") problems.push(`The record has no ${e.elementType ?? "element"} named '${e.name}'.`);
  }

  const binding = new Map([...present].map((n) => {
    const s = l.eff.get(byName.get(n)!.id)!;
    return [n, new Map([...s.requirements, ...s.guardrails].map((r) => [`${r.kind}:${r.name}`, r]))];
  }));
  const defined = new Set([...l.m.defs.values()].map((d) => `${d.kind}:${d.display}`));
  const claimed = new Set<string>();
  for (const r of plan.rules ?? []) {
    const key = `${r.kind}:${r.name}`;
    if (!defined.has(key)) {
      if (r.mark === "new") pending.push(`${r.kind} '${r.name}' is not in the record yet.`);
      else if (r.mark !== "removed") problems.push(`The record has no ${r.kind} named '${r.name}'.`);
    }
    for (const n of r.binds ?? listed.keys()) {
      if (!listed.has(n)) { problems.push(`${r.kind} '${r.name}' is said to bind '${n}', which the plan lists as neither touched nor affected.`); continue; }
      claimed.add(`${key}:${n}`);
      if (!present.has(n) || !defined.has(key)) continue;
      const binds = binding.get(n)!.has(key);
      if (r.mark === "removed" && binds) pending.push(`${r.kind} '${r.name}' still binds '${n}'.`);
      else if (r.mark === "new" && !binds) pending.push(`${r.kind} '${r.name}' does not bind '${n}' yet.`);
      else if (!r.mark && !binds) problems.push(`${r.kind} '${r.name}' does not bind '${n}'.`);
    }
  }
  for (const [n, rules] of binding) for (const [key, r] of rules)
    if (!claimed.has(`${key}:${n}`)) problems.push(`${r.kind} '${r.name}' binds '${n}' (${r.provenance.join("; ")}), but the plan does not say so.`);

  for (const s of plan.specs ?? []) {
    const f = s.function ? listed.get(s.function) : undefined;
    const type = s.function ? byName.get(s.function)?.type ?? f?.elementType : undefined;
    if (!s.function) problems.push(`Spec requirement '${s.requirement}' names no Contour Function.`);
    else if (type && type !== ElementType.Function) problems.push(`Spec requirement '${s.requirement}' names '${s.function}', which is a ${type}, not a Function.`);
    else if (!type && !f?.mark) problems.push(`Spec requirement '${s.requirement}' names Function '${s.function}', which is not in the record.`);
    else if (!f) problems.push(`Spec requirement '${s.requirement}' details '${s.function}', which the plan lists as neither touched nor affected.`);
  }

  const touched = new Set(plan.touched.filter((e) => present.has(e.name)).map((e) => byName.get(e.name)!.id));
  const own = new Map(l.m.elements.map((e) => [e.id, e]));
  const notListed = [...await affectedBy(l.m, touched)].flatMap(([id, because]) => {
    const e = own.get(id);
    return e && !listed.has(e.name) ? [{ name: e.name, elementType: e.type, because }] : [];
  });
  return { ok: !problems.length, problems, pending, notListed, changeSet: set && { id: set.id, title: set.title, status: set.status } };
}
