// Export Graph dependency views (Requirements: Dependency Edges Are Derived From Uses, Event Coupling
// Is Shown Apart From Calls, Dependency Views Show Only Their Own Level, Diagram Offers Dependency Views; Guardrail: Graph Derives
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

test("systems view draws only Systems, with a call edge and a separate event edge, labelled by verb only", { skip }, async () => {
  const s = await seed();
  const g = await render.exportGraph(s.billing.id, "systems");
  assert.ok(g.nodes.every((n) => n.elementType === "System"), "only Systems are drawn");
  assert.ok(g.nodes.some((n) => n.id === s.solo.id), "a System that depends on no one is still a node");
  const mine = g.edges.filter((e) => e.from === s.billing.id && e.to === s.payments.id);
  const call = mine.find((e) => e.coupling === "call")!;
  const event = mine.find((e) => e.coupling === "event")!;
  assert.deepEqual([call.verb, call.label, call.count, call.hint], ["depends-on", "depends-on", 1, "Raise Invoice > Charge"]);
  assert.deepEqual([event.verb, event.label], ["consumes", "consumes"], "an Event is never depends-on, and is not named on the edge");
  assert.ok(!g.edges.some((e) => e.from === s.payments.id), "the producer does not depend on its consumer");
});

test("a Component's view: it, what it depends on and what depends on it, one step out, any System", { skip }, async () => {
  const s = await seed();
  const scope = (await svc.retrieveSystemScope(s.billing.id)).elements;
  const invoicing = scope.find((e) => e.name === "Invoicing")!.id;
  const ledger = scope.find((e) => e.name === "Ledger")!.id;

  const g = await render.exportGraph(invoicing, "components");
  const names = g.nodes.map((n) => n.name).sort();
  assert.deepEqual(names, ["Gateway", "Invoicing", "Ledger"]);
  assert.ok(g.nodes.every((n) => n.elementType === "Component"));
  const byName = new Map(g.nodes.map((n) => [n.name, n.id]));
  const edge = (a: string, b: string, c: string) => g.edges.find((e) => e.from === byName.get(a) && e.to === byName.get(b) && e.coupling === c);
  assert.deepEqual([edge("Invoicing", "Ledger", "call")?.verb, edge("Invoicing", "Ledger", "call")?.count], ["depends-on", 2]);
  assert.ok(edge("Invoicing", "Gateway", "call"));
  assert.equal(edge("Invoicing", "Gateway", "event")?.label, "consumes");
  assert.notEqual(g.nodes.find((n) => n.name === "Gateway")!.systemId, s.billing.id, "a neighbour System's Component is included");

  // From the other side: Ledger shows who depends on it, and nothing two steps away.
  const l = await render.exportGraph(ledger, "components");
  assert.deepEqual(l.nodes.map((n) => n.name).sort(), ["Invoicing", "Ledger"]);
  assert.deepEqual(l.edges.map((e) => [e.from, e.to, e.verb]), [[invoicing, ledger, "depends-on"]]);
});

test("view is ignored where it does not apply, the default is unchanged, and nothing is stored", { skip }, async () => {
  const s = await seed();
  const fn = (await svc.searchSpecifications({ exactName: "Raise Invoice", systemId: s.billing.id })).items[0];
  assert.ok(fn);
  const scope = async () => (await svc.retrieveSystemScope(s.billing.id)).elements.length;
  const n0 = await scope();
  const before = await render.exportGraph(s.billing.id);
  await render.exportGraph(s.billing.id, "systems");
  assert.deepEqual(await render.exportGraph(s.billing.id, "components"), before, "components on a System is its plain graph");
  assert.deepEqual(await render.exportGraph(fn.id, "systems"), await render.exportGraph(fn.id));
  assert.equal(await scope(), n0);
});
