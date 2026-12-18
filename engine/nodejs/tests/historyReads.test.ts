// Reading history (Functions: List Element Versions, Retrieve Element at a version, Diff Element,
// List Definition Versions, Diff Definition; Requirements: Delta Is Typed And Field Keyed, Delta
// States Code Implications, Definition Change Shows Its Impact, Deleted Elements Keep Their History).
//
// Needs a disposable PostgreSQL — never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc;
let errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  errors = await import("../src/core/errors.js");
});

after(async () => {
  if (svc) await svc.pool.end();
});

const fnType = "Function" as never;

async function seed() {
  const sys = await svc.storeElement({
    element: { name: `Reads ${randomUUID().slice(0, 8)}`, elementType: "System" as never }, record: { description: "s" },
  });
  const check = await svc.storeElement({
    element: { name: "Check Stock", elementType: fnType, systemId: sys.id },
    record: { description: "c", result: "In Stock" },
  });
  const fn = await svc.storeElement({
    element: { name: "Place Order", elementType: fnType, systemId: sys.id },
    record: { description: "p", result: "Placed", steps: [{ calls: "Check Stock" }, { produces: "Order Placed" }] },
    changeNote: "created",
  });
  return { sys, check, fn };
}

test("diff defaults to latest vs the one before and compares steps one by one", { skip }, async () => {
  const { sys, fn } = await seed();
  await svc.storeElement({
    element: { id: fn.id, name: "Place Order", elementType: fnType, systemId: sys.id },
    record: {
      description: "p", result: "Placed",
      steps: [{ reads: "Customer" }, { calls: "Check Stock" }, { produces: "Order Placed" }],
      alternatives: { "Out Of Stock": "Nothing in stock." },
    },
    changeNote: "read customer first; new outcome",
  });
  const d = await svc.diffElement(fn.id);
  assert.equal(d.from, 1);
  assert.equal(d.to, 2);
  const steps = d.changes.filter((c) => c.field === "steps");
  assert.deepEqual(steps.map((c) => [c.kind, c.name]), [["added", "step 1"]], "one inserted step, the others unchanged");
  assert.match(steps[0].implication, /reads Customer/);
  const alt = d.changes.find((c) => c.field === "alternatives");
  assert.equal(alt?.kind, "added");
  assert.equal(alt?.name, "Out Of Stock");
});

test("diff reports a rename and a relationship change beside the record", { skip }, async () => {
  const { sys, check, fn } = await seed();
  await svc.storeElement({
    element: { id: fn.id, name: "Submit Order", elementType: fnType, systemId: sys.id },
    record: { description: "p", result: "Placed", steps: [{ produces: "Order Placed" }] },
  });
  const d = await svc.diffElement(fn.id, 1, 2);
  const name = d.changes.find((c) => c.field === "name");
  assert.equal(name?.value, "Submit Order");
  assert.match(name!.implication, /Renamed from 'Place Order'/);
  const rel = d.changes.find((c) => c.field === "relationships");
  assert.deepEqual([rel?.kind, rel?.verb, rel?.name], ["removed", "calls", check.name]);
  assert.deepEqual(d.changes.filter((c) => c.field === "steps").map((c) => c.kind), ["removed"]);
});

test("a removed element's history can still be listed, read and compared", { skip }, async () => {
  const { fn } = await seed();
  await svc.deleteElement(fn.id, { changeNote: "retired" });
  const versions = await svc.listElementVersions(fn.id);
  assert.deepEqual(versions.map((v) => [v.version, v.deleted, v.name]), [[2, true, "Place Order"], [1, false, "Place Order"]]);

  const d = await svc.diffElement(fn.id);
  assert.deepEqual(d.changes.map((c) => [c.field, c.kind]), [["element", "removed"]]);
  assert.equal(d.element.name, "Place Order");

  const at1 = await svc.retrieveElement(fn.id, 1);
  assert.equal(at1.element.version, 1);
  assert.equal(at1.record?.body.description, "p");
  assert.deepEqual(at1.relationships.map((r) => [r.verb, r.to_name]), [["calls", "Check Stock"]]);
});

test("reading or comparing a version that was never recorded is No Such Revision", { skip }, async () => {
  const { fn } = await seed();
  await assert.rejects(svc.retrieveElement(fn.id, 9), (e: unknown) => e instanceof errors.NoSuchRevision);
  await assert.rejects(svc.diffElement(fn.id), (e: unknown) => e instanceof errors.NoSuchRevision, "v1 has no version before it");
  await assert.rejects(svc.diffElement(fn.id, 1, 9), (e: unknown) => e instanceof errors.NoSuchRevision);
  await assert.rejects(svc.listElementVersions(randomUUID()), (e: unknown) => e instanceof errors.NotFound);
  await assert.rejects(svc.retrieveElement(randomUUID(), 1), (e: unknown) => e instanceof errors.NotFound);
});

test("retrieving without a version still returns the current element", { skip }, async () => {
  const { fn } = await seed();
  const cur = await svc.retrieveElement(fn.id);
  assert.equal(cur.element.version, 1);
  assert.ok(cur.relationships.some((r) => r.verb === "calls"));
});

test("a definition's history and diff name every element that references it", { skip }, async () => {
  const name = `Minimum Order ${randomUUID().slice(0, 8)}`;
  const id = randomUUID();
  const a = await seed();
  await svc.storeRequirement(id, name, "At least 10.", { changeNote: "added", home: { systemId: a.sys.id } });
  await svc.storeElement({
    element: { id: a.fn.id, name: "Place Order", elementType: fnType, systemId: a.sys.id },
    record: { description: "p", result: "Placed", requirements: [name] },
  });
  await svc.storeRequirement(id, name, "At least 20.", { changeNote: "raised" });

  const versions = await svc.listDefinitionVersions("Requirement", name, { systemId: a.sys.id });
  assert.deepEqual(versions.map((v) => [v.version, v.description, v.changeNote, v.current]),
    [[2, "At least 20.", "raised", true], [1, "At least 10.", "added", false]]);

  const d = await svc.diffDefinition("Requirement", name, null, null, { systemId: a.sys.id });
  assert.deepEqual([d.from, d.to, d.fromDescription, d.toDescription], [1, 2, "At least 10.", "At least 20."]);
  assert.deepEqual(new Set(d.impact.map((i) => i.systemName)), new Set([a.sys.name]), "the System that holds the rule is named");
  assert.ok(d.impact.every((i) => i.name === "Place Order"));

  await assert.rejects(svc.diffDefinition("Requirement", name, 1, 5), (e: unknown) => e instanceof errors.NoSuchRevision);
  await assert.rejects(svc.listDefinitionVersions("Guardrail", name), (e: unknown) => e instanceof errors.NotFound);
});

test("a removed definition's history is still readable by its name", { skip }, async () => {
  const name = `Temporary Rule ${randomUUID().slice(0, 8)}`;
  const sys = (await seed()).sys;
  await svc.storeGuardrail(randomUUID(), name, "Stay put.", { home: { systemId: sys.id } });
  await svc.deleteGuardrail(name, { systemId: sys.id }, { changeNote: "gone" });
  const versions = await svc.listDefinitionVersions("Guardrail", name);
  assert.deepEqual(versions.map((v) => [v.version, v.deleted, v.changeNote]), [[2, true, "gone"], [1, false, null]]);
  const d = await svc.diffDefinition("Guardrail", name);
  assert.deepEqual(d.impact, []);
});
