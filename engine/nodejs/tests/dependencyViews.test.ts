// Export Graph dependency views (Requirements: Dependency Edges Are Derived From Uses, Event Coupling
// Is Shown Apart From Calls, Dependency Views Show Only Their Own Level; Guardrail: Graph Derives
// Only From Stored State). Needs a disposable PostgreSQL — see storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Render = typeof import("../src/core/render.js");
let svc: Svc, render: Render;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  render = await import("../src/core/render.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
const u = () => randomUUID().slice(0, 8);
async function put(systemId: string | undefined, name: string, elementType: string, record: Record<string, unknown>) {
  return svc.storeElement({ element: { name, elementType: T(elementType), ...(systemId ? { systemId } : {}) }, record });
}

// Two Systems. Billing: Components Invoicing and Ledger; Invoicing uses Ledger (same System) and
// Payments (neighbour System) and consumes Payments' Event. Payments: Component Gateway.
async function seed() {
  const x = u();
  const ev = `Payment Completed ${x}`, api = `Payments API ${x}`;
  const billing = await put(undefined, `Billing ${x}`, "System", { description: "b" });
  const payments = await put(undefined, `Payments ${x}`, "System", { description: "p" });
  const solo = await put(undefined, `Solo ${x}`, "System", { description: "no components yet" });

  // Payments side
  await put(payments.id, "Charge", "Function", { description: "c", result: "Charged" });
  await put(payments.id, ev, "Event", { description: "e" });
  await put(payments.id, "Gateway", "Component", { performs: ["Charge"], produces: [ev] });
  await put(payments.id, "Billing Clerk", "Actor", { description: "Billing, as a caller", uses: ["Charge"] });
  await put(payments.id, api, "Interface", { serves: "Billing Clerk", exposes: ["Charge"] });

  // Billing side
  await put(billing.id, "Post Entry", "Function", { description: "p", result: "Posted" });
  await put(billing.id, "Ledger", "Component", { performs: ["Post Entry"] });
  await put(billing.id, "Ledger Access", "Interface", { serves: "System", exposes: ["Post Entry"] });
  await put(billing.id, "Raise Invoice", "Function", {
    description: "r", result: "Raised",
    steps: [{ uses: "Ledger Access / Post Entry" }, { uses: `${api} / Charge` }],
  });
  await put(billing.id, "Close Invoice", "Function", {
    description: "c", result: "Closed",
    steps: [{ consumes: ev }, { uses: "Ledger Access / Post Entry" }],
  });
  await put(billing.id, "Invoicing", "Component", { performs: ["Raise Invoice", "Close Invoice"] });
  return { billing, payments, solo, ev };
}

test("systems view draws only Systems, with a counted call edge and a separate dashed-able event edge", { skip }, async () => {
  const s = await seed();
  const g = await render.exportGraph(s.billing.id, "systems");
  assert.ok(g.nodes.every((n) => n.elementType === "System"), "only Systems are drawn");
  assert.ok(g.nodes.some((n) => n.id === s.solo.id), "a System that depends on no one is still a node");
  const mine = g.edges.filter((e) => e.from === s.billing.id && e.to === s.payments.id);
  const call = mine.find((e) => e.coupling === "call")!;
  const event = mine.find((e) => e.coupling === "event")!;
  assert.deepEqual([call.verb, call.count, call.hint], ["depends-on", 1, "Raise Invoice > Charge"]);
  assert.equal(event.verb, "consumes", "an Event is never reported as depends-on");
  assert.match(event.label, new RegExp(s.ev));
  assert.ok(!g.edges.some((e) => e.from === s.payments.id), "the producer does not depend on its consumer");
});

test("components view shows the System's Components and their derived depends-on, neighbours as context", { skip }, async () => {
  const s = await seed();
  const g = await render.exportGraph(s.billing.id, "components");
  const byName = new Map(g.nodes.map((n) => [n.name, n]));
  assert.deepEqual([...byName.keys()].sort(), ["Gateway", "Invoicing", "Ledger"]);
  assert.ok(g.nodes.every((n) => n.elementType === "Component"));
  const edge = (a: string, b: string, c: string) => g.edges.find((e) => e.from === byName.get(a)!.id && e.to === byName.get(b)!.id && e.coupling === c)!;
  const toLedger = edge("Invoicing", "Ledger", "call");
  assert.deepEqual([toLedger.verb, toLedger.count], ["depends-on", 2], "two uses of Post Entry are summarized");
  assert.equal(toLedger.hint, "Close Invoice > Post Entry\nRaise Invoice > Post Entry");
  assert.equal(edge("Invoicing", "Gateway", "call").count, 1);
  assert.equal(edge("Invoicing", "Gateway", "event").verb, "consumes");
});

test("a System with no Components yet is shown alone", { skip }, async () => {
  const s = await seed();
  const g = await render.exportGraph(s.solo.id, "components");
  assert.deepEqual([g.nodes.map((n) => n.id), g.edges], [[s.solo.id], []]);
});

test("view is ignored for a non-System element, the default is unchanged, and nothing is stored", { skip }, async () => {
  const s = await seed();
  const fn = (await svc.searchSpecifications({ exactName: "Raise Invoice", systemId: s.billing.id })).items[0];
  const before = await render.exportGraph(s.billing.id);
  const rels = async () => (await svc.retrieveSystemScope(s.billing.id)).elements.length;
  const n0 = await rels();
  await render.exportGraph(s.billing.id, "systems");
  await render.exportGraph(s.billing.id, "components");
  assert.equal(await rels(), n0);
  assert.deepEqual(await render.exportGraph(s.billing.id, "functions"), before);
  assert.ok(fn);
  assert.deepEqual(await render.exportGraph(fn.id, "systems"), await render.exportGraph(fn.id));
});
