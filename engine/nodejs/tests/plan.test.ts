// Scope Change and Check Plan: a planned change held against the record, or against a draft of it.
//
// Needs a disposable PostgreSQL — never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type PlanMod = typeof import("../src/core/plan.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc, cs: Cs, plan: PlanMod, errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  plan = await import("../src/core/plan.js");
  errors = await import("../src/core/errors.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
type Sys = { id: string; name: string };
const el = (sys: Sys, type: string, name: string, record: Record<string, unknown> = {}) =>
  svc.storeElement({ element: { name, elementType: T(type), systemId: sys.id }, record: { description: name, ...record } });
const define = (sys: Sys, kind: "Requirement" | "Guardrail", name: string) =>
  svc[kind === "Requirement" ? "storeRequirement" : "storeGuardrail"](randomUUID(), name, `${name} text`, { home: { systemId: sys.id } });

// A shop: a System Guardrail, a Function with its own Requirement, its data, its Interface and Actor;
// and another System whose Function uses it.
async function shop() {
  const t = randomUUID().slice(0, 8);
  const sys = await svc.storeElement({ element: { name: `Shop ${t}`, elementType: T("System") }, record: { description: "s" } });
  await define(sys, "Guardrail", "All Or Nothing"); await define(sys, "Guardrail", "Own Only"); await define(sys, "Requirement", "Fast");
  await svc.storeElement({ element: { id: sys.id, name: sys.name, elementType: T("System") }, record: { description: "s", guardrails: ["All Or Nothing"] } });
  await el(sys, "DataObject", "Order", { schema: { id: "uuid" } });
  const cancel = await el(sys, "Function", "Cancel", { result: "Cancelled", requirements: ["Fast"], steps: [{ modifies: "Order" }] });
  await el(sys, "Function", "Fetch", { result: "Found", steps: [{ reads: "Order" }] });
  await el(sys, "Function", "Quote", { result: "Quoted" });
  await el(sys, "Component", "service", { rationale: "r", performs: ["Cancel", "Fetch", "Quote"], owns: ["Order"] });
  await el(sys, "Actor", "Customer", { uses: ["Cancel"], guardrails: ["Own Only"] });
  const api = `API ${t}`;
  await el(sys, "Interface", api, { serves: "Customer", rationale: "r", exposes: { Cancel: { responses: { Cancelled: 200 } } } });
  await el(sys, "Interface", "Staff API", { serves: "Customer", rationale: "r", exposes: { Fetch: { responses: { Found: { code: 200, body: "Order { id }" } } } } });
  const other = await svc.storeElement({ element: { name: `Desk ${t}`, elementType: T("System") }, record: { description: "s" } });
  await el(other, "Function", "Close Ticket", { result: "Closed", steps: [{ uses: `${api} / Cancel` }] });
  return { sys, other, cancel, api };
}
const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort();

test("Scope Change lists what one step outward reaches, in any System, with why and what binds it", { skip }, async () => {
  const { sys, other, api } = await shop();
  const s = await plan.scopeChange(sys.id, ["Cancel", "No Such", "Cancel"]);
  assert.deepEqual(names(s.touched), ["Cancel"]);
  assert.deepEqual(s.unknown, ["No Such"]);
  assert.deepEqual(s.touched[0].requirements.map((r) => r.name), ["Fast"]);
  assert.deepEqual(names(s.affected), [api, "Close Ticket"].sort());
  const desk = s.affected.find((a) => a.name === "Close Ticket")!;
  assert.deepEqual([desk.systemId, desk.because, desk.guardrails], [other.id, ["uses Cancel"], []]); // bound by its own System
  assert.deepEqual(names(s.affected.find((a) => a.name === api)!.guardrails), ["All Or Nothing", "Own Only"]);

  const data = await plan.scopeChange(sys.id, ["Order"]);
  assert.deepEqual(data.affected.map((a) => [a.name, a.because]).sort(), [
    ["Cancel", ["modifies Order"]], ["Fetch", ["reads Order"]], ["Staff API", ["its contract names Order"]]]);
  assert.deepEqual((await plan.scopeChange(sys.id, [api])).affected.map((a) => a.because), [[`uses ${api}`]]);
  assert.deepEqual(names((await plan.scopeChange(sys.id, ["service"])).affected), ["Cancel", "Fetch", "Order", "Quote"]);
});

const goodPlan = (api: string): import("../src/core/plan.js").Plan => ({
  touched: [{ name: "Cancel", elementType: "Function" }], affected: [{ name: api, elementType: "Interface" }],
  rules: [{ kind: "Guardrail", name: "All Or Nothing" }, { kind: "Guardrail", name: "Own Only", binds: [api] }, { kind: "Requirement", name: "Fast", binds: ["Cancel"] }],
  specs: [{ requirement: "R", function: "Cancel" }],
});

test("Check Plan passes a plan that agrees with the record, and names each way another does not", { skip }, async () => {
  const { sys, api } = await shop();
  assert.deepEqual(await plan.checkPlan(sys.id, goodPlan(api), { committed: true }), { ok: true, problems: [], pending: [], notListed: [], changeSet: null });

  const bad = goodPlan(api);
  bad.touched.push({ name: "Cancle", elementType: "Function" }, { name: "Order", elementType: "Event" });
  bad.affected = [];
  bad.rules = [{ kind: "Guardrail", name: "All Or Nothing", binds: ["Cancel", api] }, { kind: "Requirement", name: "Quick" }, { kind: "Guardrail", name: "Own Only", binds: ["Cancel"] }];
  bad.specs = [{ requirement: "A" }, { requirement: "B", function: "Order" }, { requirement: "C", function: "Fetch" }, { requirement: "D", function: "Nope" }];
  const r = await plan.checkPlan(sys.id, bad);
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    "The record has no Function named 'Cancle'.",
    "'Order' is a DataObject in the record, not a Event.",
    `Guardrail 'All Or Nothing' is said to bind '${api}', which the plan lists as neither touched nor affected.`,
    "The record has no Requirement named 'Quick'.",
    "Guardrail 'Own Only' does not bind 'Cancel'.",
    "Requirement 'Fast' binds 'Cancel' (direct), but the plan does not say so.",
    "Spec requirement 'A' names no Contour Function.",
    "Spec requirement 'B' names 'Order', which is a DataObject, not a Function.",
    "Spec requirement 'C' details 'Fetch', which the plan lists as neither touched nor affected.",
    "Spec requirement 'D' names Function 'Nope', which is not in the record.",
  ]);
  assert.deepEqual(r.notListed.map((n) => n.name), [api]);
});

test("what the plan marks new waits for the record change: pending, then read from the draft, then in", { skip }, async () => {
  const { sys, cancel, api } = await shop();
  const p = goodPlan(api);
  p.rules!.push({ kind: "Requirement", name: "Window", binds: ["Cancel"], mark: "new" });
  p.touched.push({ name: "Refund", elementType: "Function", mark: "new" });
  p.specs!.push({ requirement: "S", function: "Refund" });
  p.changesRecord = true;
  const before = await plan.checkPlan(sys.id, p);
  assert.equal(before.ok, true);
  assert.equal(before.pending.length, 3); // the Function, the Requirement, and no Change Set named
  assert.equal((await plan.checkPlan(sys.id, p, { committed: true })).ok, false);

  const set = await cs.openChangeSet({ systemId: sys.id, title: "window" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Requirement", operation: "store", payload: { name: "Window", description: "24 hours" } });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", payload: { name: "Refund", elementType: "Function", record: { description: "d", result: "Refunded" } } });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", id: cancel.id,
    payload: { name: "Cancel", elementType: "Function", record: { description: "d", result: "Cancelled", requirements: ["Fast", "Window"], steps: [{ modifies: "Order" }] } } });
  const draft = await plan.checkPlan(sys.id, p, { changeSetId: set.id });
  assert.deepEqual([draft.ok, draft.problems, draft.changeSet?.status], [true, [], "draft"]);
  assert.deepEqual(draft.pending, ["Change Set 'window' is a draft: it is not approved and committed yet."]);
  assert.equal((await plan.checkPlan(sys.id, p, { changeSetId: set.id, committed: true })).ok, false);
  assert.equal((await plan.scopeChange(sys.id, ["Refund"])).unknown.length, 1); // the draft was not applied

  await cs.commitChangeSet(set.id);
  const after = await plan.checkPlan(sys.id, p, { changeSetId: set.id, committed: true });
  assert.deepEqual([after.ok, after.pending], [true, []]);
});

test("a draft that would be refused is a problem, and a Change Set must be this System's", { skip }, async () => {
  const { sys, other, api } = await shop();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "broken" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", payload: { name: "Bad", elementType: "Function", record: { description: "d", result: "Done", requirements: ["Missing"] } } });
  const r = await plan.checkPlan(sys.id, goodPlan(api), { changeSetId: set.id });
  assert.ok(r.problems.some((x) => x.startsWith("The record change would be refused:")), r.problems.join("\n"));
  await assert.rejects(plan.checkPlan(other.id, goodPlan(api), { changeSetId: set.id }), (e: unknown) => e instanceof errors.OutsideChangeSetSystem);
  await assert.rejects(plan.checkPlan(sys.id, goodPlan(api), { changeSetId: randomUUID() }), (e: unknown) => e instanceof errors.NoSuchChangeSet);
  await assert.rejects(plan.scopeChange("nope", ["Cancel"]), (e: unknown) => e instanceof errors.NotFound);
});
