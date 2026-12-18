// The Console's definition editor through its own entry point (the Meanings UI binding transport,
// /bff): every outcome of Define Bundle and Delete Definition, Define Requirement or Guardrail's
// Version Conflict, and Open Model listing every definition a System holds (Resolve ... asked for
// all). Requirements: Stale Writes Are Refused, Deleted Elements Keep Their History, Definitions
// Resolve In One Query, A Draft Is Read Where It Is Worked On.
//
// Needs a disposable PostgreSQL — never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
let svc: Svc, cs: Cs, app: FastifyInstance;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  const Fastify = (await import("fastify")).default;
  const { registerBffApi } = await import("../src/server/bffApi.js");
  app = Fastify();
  await registerBffApi(app);
  await app.ready();
});
after(async () => { if (app) await app.close(); if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
const u = () => randomUUID().slice(0, 8);
const newSystem = () => svc.storeElement({ element: { name: `DE ${u()}`, elementType: T("System") }, record: { description: "s" } });
const req = (systemId: string, name: string) => svc.storeRequirement(randomUUID(), name, `${name} text`, { home: { systemId } });
const call = async (method: "PUT" | "DELETE" | "POST", path: string, payload: Record<string, unknown>) => {
  const r = await app.inject({ method, url: `/bff${path}`, payload, headers: { "x-contour-modeler": "Tester" } });
  return { status: r.statusCode, body: r.json() as Record<string, unknown> };
};
const defineBundle = (id: string, p: Record<string, unknown>) => call("PUT", `/bundles/${id}`, p);

test("Define Bundle: Defined, then Version Conflict for a save over a newer one", { skip }, async () => {
  const sys = await newSystem();
  await req(sys.id, "Audit Trail");
  const id = randomUUID();
  const first = await defineBundle(id, { name: `Compliance ${u()}`, systemId: sys.id, requirements: ["Audit Trail"], expectedVersion: 0 });
  assert.equal(first.status, 200);
  assert.equal(first.body.outcome, "Defined");
  const b = first.body.bundle as { version: number; name: string; requirements: string[]; systemId: string };
  assert.deepEqual(b.requirements, ["Audit Trail"]);
  assert.equal(b.systemId, sys.id);
  const again = await defineBundle(id, { name: b.name, systemId: sys.id, description: "now with text", expectedVersion: b.version });
  assert.equal(again.body.outcome, "Defined");
  const stale = await defineBundle(id, { name: b.name, systemId: sys.id, description: "stale", expectedVersion: b.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.outcome, "Version Conflict");
});

test("Define Bundle: Invalid for an out-of-reach member, a self-include or a missing System", { skip }, async () => {
  const sys = await newSystem(), other = await newSystem();
  await req(other.id, "Not Mine");
  const name = `B ${u()}`;
  const notMine = await defineBundle(randomUUID(), { name, systemId: sys.id, requirements: ["Not Mine"], expectedVersion: 0 });
  assert.equal(notMine.status, 422);
  const self = await defineBundle(randomUUID(), { name, systemId: sys.id, bundles: [name], expectedVersion: 0 });
  assert.equal(self.status, 422);
  const noHome = await defineBundle(randomUUID(), { name, expectedVersion: 0 });
  assert.equal(noHome.status, 422, "the Console never creates a global Bundle");
});

test("Define Bundle: Name Taken across Systems", { skip }, async () => {
  const a = await newSystem(), b = await newSystem();
  const name = `Shared Name ${u()}`;
  assert.equal((await defineBundle(randomUUID(), { name, systemId: a.id, expectedVersion: 0 })).body.outcome, "Defined");
  const taken = await defineBundle(randomUUID(), { name, systemId: b.id, expectedVersion: 0 });
  assert.equal(taken.status, 422);
  assert.match(String((taken.body.violations as string[])[0]), /already exists/);
});

test("Define Bundle and Define Requirement stage into an open draft, and Change Set Not Open once it is gone", { skip }, async () => {
  const sys = await newSystem();
  const draft = await cs.openChangeSet({ systemId: sys.id, title: "draft", openedBy: "t" });
  const name = `Staged ${u()}`;
  const staged = await defineBundle(randomUUID(), { name, systemId: sys.id, changeSetId: draft.id, expectedVersion: 0 });
  assert.equal(staged.body.outcome, "Staged");
  // Open Model through the draft lists the staged Bundle; the baseline does not.
  const through = await call("POST", "/bundles/resolve", { all: true, systemId: sys.id, cs: draft.id });
  assert.ok((through.body as unknown as { name: string }[]).some((b) => b.name === name));
  const base = await call("POST", "/bundles/resolve", { all: true, systemId: sys.id });
  assert.ok(!(base.body as unknown as { name: string }[]).some((b) => b.name === name));
  const r = await call("PUT", `/requirements/${randomUUID()}`, { name: `R ${u()}`, description: "d", systemId: sys.id, changeSetId: draft.id, expectedVersion: 0 });
  assert.equal(r.body.outcome, "Staged");
  await cs.abandonChangeSet(draft.id);
  const closed = await defineBundle(randomUUID(), { name: `Late ${u()}`, systemId: sys.id, changeSetId: draft.id, expectedVersion: 0 });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.outcome, "Change Set Not Open");
});

test("Define Requirement or Guardrail: a save over a newer one is a Version Conflict, not Name Taken", { skip }, async () => {
  const sys = await newSystem();
  const id = randomUUID();
  const name = `Rule ${u()}`;
  const first = await call("PUT", `/requirements/${id}`, { name, description: "v1", systemId: sys.id, category: "Security", expectedVersion: 0 });
  assert.equal(first.body.outcome, "Defined");
  const d = first.body.definition as { version: number; category: string; status: string };
  assert.equal(d.category, "Security");
  assert.equal(d.status, "active");
  const dep = await call("PUT", `/requirements/${id}`, { name, description: "v2", systemId: sys.id, status: "deprecated", expectedVersion: d.version });
  assert.equal((dep.body.definition as { status: string }).status, "deprecated");
  const stale = await call("PUT", `/requirements/${id}`, { name, description: "v3", systemId: sys.id, expectedVersion: d.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.outcome, "Version Conflict");
  // Staged into a draft with the version it was opened at: also refused when it moved.
  const draft = await cs.openChangeSet({ systemId: sys.id, title: "draft", openedBy: "t" });
  const stagedStale = await call("PUT", `/requirements/${id}`, { name, description: "v4", systemId: sys.id, changeSetId: draft.id, expectedVersion: d.version });
  assert.equal(stagedStale.status, 409);
  assert.equal(stagedStale.body.outcome, "Version Conflict");
  await cs.abandonChangeSet(draft.id);
});

test("Delete Definition: Still Referenced, then Deleted with history kept, then Already Absent", { skip }, async () => {
  const sys = await newSystem();
  const r = await req(sys.id, `Doomed ${u()}`);
  const bundleId = randomUUID();
  const bName = `Holder ${u()}`;
  const held = await defineBundle(bundleId, { name: bName, systemId: sys.id, requirements: [r.name], expectedVersion: 0 });
  const bv = (held.body.bundle as { version: number }).version;
  const fn = await svc.storeElement({ element: { name: `Fn ${u()}`, elementType: T("Function"), systemId: sys.id }, record: { result: "Done", bundles: [bName] } });

  const reqStill = await call("DELETE", `/requirements/${r.id}`, { name: r.name, systemId: sys.id, expectedVersion: r.version });
  assert.equal(reqStill.status, 409);
  assert.equal(reqStill.body.outcome, "Still Referenced");
  const bunStill = await call("DELETE", `/bundles/${bundleId}`, { name: bName, systemId: sys.id, expectedVersion: bv });
  assert.equal(bunStill.body.outcome, "Still Referenced");

  await svc.storeElement({ element: { id: fn.id, name: fn.name, elementType: T("Function"), systemId: sys.id }, record: { result: "Done" } });
  const staleBundle = await call("DELETE", `/bundles/${bundleId}`, { name: bName, systemId: sys.id, expectedVersion: bv + 5 });
  assert.equal(staleBundle.status, 409);
  assert.equal(staleBundle.body.outcome, "Version Conflict");
  assert.equal((await call("DELETE", `/bundles/${bundleId}`, { name: bName, systemId: sys.id, expectedVersion: bv })).body.outcome, "Deleted");
  assert.equal((await call("DELETE", `/requirements/${r.id}`, { name: r.name, systemId: sys.id, expectedVersion: r.version })).body.outcome, "Deleted");
  assert.equal((await call("DELETE", `/requirements/${r.id}`, { name: r.name, systemId: sys.id })).body.outcome, "Already Absent");

  const versions = await svc.listDefinitionVersions("Requirement", r.name, { systemId: sys.id });
  assert.ok(versions.some((v: { deleted: boolean }) => v.deleted), "a final version marked deleted is kept");
});

test("Delete Definition while a Change Set is active stages the deletion; Change Set Not Open once it is gone", { skip }, async () => {
  const sys = await newSystem();
  const r = await req(sys.id, `Staged Delete ${u()}`);
  const draft = await cs.openChangeSet({ systemId: sys.id, title: "draft", openedBy: "t" });
  const staged = await call("DELETE", `/requirements/${r.id}`, { name: r.name, systemId: sys.id, changeSetId: draft.id, expectedVersion: r.version });
  assert.equal(staged.body.outcome, "Staged");
  const through = await call("POST", "/requirements/resolve", { all: true, systemId: sys.id, cs: draft.id });
  const marked = (through.body as unknown as { name: string; change?: string }[]).find((d) => d.name === r.name);
  assert.equal(marked?.change, "removed");
  assert.equal((await svc.resolveRequirements([r.name], sys.id)).length, 1, "the baseline keeps it until commit");
  await cs.abandonChangeSet(draft.id);
  const closed = await call("DELETE", `/requirements/${r.id}`, { name: r.name, systemId: sys.id, changeSetId: draft.id });
  assert.equal(closed.body.outcome, "Change Set Not Open");
});

test("Open Model lists every definition a System holds, referenced or not, and the Bundles it reaches", { skip }, async () => {
  const sys = await newSystem(), other = await newSystem();
  await req(sys.id, "Unreferenced One");
  await req(other.id, "Someone Else's");
  await svc.storeGuardrail(randomUUID(), "Lone Guardrail", "text", { home: { systemId: sys.id } });
  await defineBundle(randomUUID(), { name: `Own ${u()}`, systemId: sys.id, expectedVersion: 0 });
  const reqs = (await call("POST", "/requirements/resolve", { all: true, systemId: sys.id })).body as unknown as { name: string }[];
  assert.deepEqual(reqs.map((d) => d.name), ["Unreferenced One"]);
  const grs = (await call("POST", "/guardrails/resolve", { all: true, systemId: sys.id })).body as unknown as { name: string }[];
  assert.deepEqual(grs.map((d) => d.name), ["Lone Guardrail"]);
  const bns = (await call("POST", "/bundles/resolve", { all: true, systemId: sys.id })).body as unknown as { name: string; systemId: string | null }[];
  assert.ok(bns.every((b) => b.systemId === sys.id || b.systemId === null));
  assert.ok(bns.some((b) => b.systemId === sys.id));
  // Without `all`, an empty name set still returns nothing.
  assert.deepEqual((await call("POST", "/requirements/resolve", { names: [], systemId: sys.id })).body, []);
});
