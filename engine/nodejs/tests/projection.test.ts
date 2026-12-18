// Reading through a Change Set (Requirement: A Draft Is Read Where It Is Worked On; Guardrail:
// Draft Never Read As Current) and Delete Change Set. Needs a disposable PostgreSQL.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type Proj = typeof import("../src/core/projection.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc, cs: Cs, proj: Proj, errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  proj = await import("../src/core/projection.js");
  errors = await import("../src/core/errors.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;

async function seed() {
  const sys = await svc.storeElement({ element: { name: `PJ ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "s" } });
  const keep = await svc.storeElement({ element: { name: "Keep", elementType: T("Function"), systemId: sys.id }, record: { description: "k", result: "Kept" } });
  const old = await svc.storeElement({ element: { name: "Old", elementType: T("Function"), systemId: sys.id }, record: { description: "o", result: "Done" } });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "draft", openedBy: "Ana via Contour Console" });
  const neu = await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store",
    payload: { name: "New", elementType: "Function", record: { description: "n", result: "Made" } }, stagedBy: "Ana via Contour Console" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", id: keep.id,
    payload: { name: "Keep", elementType: "Function", record: { description: "reworded", result: "Kept" } }, expectedVersion: keep.version, stagedBy: "Ben via Contour Console" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "delete", id: old.id });
  return { sys, keep, old, set, newId: neu.targetId };
}

test("a draft is overlaid on the scope and on element reads, marked, without applying it", { skip }, async () => {
  const s = await seed();
  const scope = await proj.retrieveSystemScopeThrough(s.sys.id, s.set.id);
  const mark = (id: string) => scope.elements.find((e) => e.id === id)?.change ?? "none";
  assert.equal(mark(s.newId), "added");
  assert.equal(mark(s.keep.id), "changed");
  assert.equal(mark(s.old.id), "removed");
  assert.equal(mark(s.sys.id), "none");
  assert.equal(scope.changeSet.status, "draft");

  const [keep, neu, old] = await proj.retrieveElementsThrough([s.keep.id, s.newId, s.old.id], s.set.id);
  assert.equal(keep.record?.body.description, "reworded", "the staged record replaces the current one");
  assert.equal(keep.element.version, s.keep.version, "the version stays the baseline's, for the stale-write check");
  assert.deepEqual([neu.element.change, neu.element.version, neu.element.system_id], ["added", 0, s.sys.id]);
  assert.equal(old.element.change, "removed");

  // Nothing applied: the baseline is untouched and no version was written.
  const plain = await svc.retrieveSystemScope(s.sys.id);
  assert.ok(!plain.elements.some((e) => e.id === s.newId));
  assert.equal((await svc.retrieveElement(s.keep.id)).record?.body.description, "k");
  assert.equal((await svc.listElementVersions(s.keep.id)).length, 1);
});

test("staged definitions are overlaid on resolve", { skip }, async () => {
  const s = await seed();
  const name = `Rule ${randomUUID().slice(0, 8)}`;
  const id = randomUUID();
  await svc.storeRequirement(id, name, "old text", { home: { systemId: s.sys.id } });
  await cs.stageChange({ changeSetId: s.set.id, targetKind: "Requirement", operation: "store", id, payload: { name, description: "new text" } });
  const fresh = `Fresh ${randomUUID().slice(0, 8)}`;
  await cs.stageChange({ changeSetId: s.set.id, targetKind: "Requirement", operation: "store", payload: { name: fresh, description: "brand new" } });
  const got = await proj.resolveRequirementsThrough([name, fresh], s.set.id, s.sys.id);
  const by = Object.fromEntries(got.map((d) => [d.name, d]));
  assert.deepEqual([by[name].description, by[name].change], ["new text", "changed"]);
  assert.deepEqual([by[fresh].description, by[fresh].change], ["brand new", "added"]);
  assert.equal((await svc.retrieveRequirement(name, { systemId: s.sys.id })).description, "old text");
});

test("a committed Change Set is the current model marked; a removed element reads as its last version", { skip }, async () => {
  const s = await seed();
  await cs.commitChangeSet(s.set.id, { committedBy: "Ana via Contour Console" });
  const scope = await proj.retrieveSystemScopeThrough(s.sys.id, s.set.id);
  const mark = (id: string) => scope.elements.find((e) => e.id === id)?.change ?? "none";
  assert.deepEqual([mark(s.newId), mark(s.keep.id), mark(s.old.id)], ["added", "changed", "removed"]);
  const gone = await proj.retrieveElementThrough(s.old.id, s.set.id);
  assert.deepEqual([gone.element.change, gone.element.name, gone.record?.body.description], ["removed", "Old", "o"]);
  // Console Writes Name Their Modeler: each version names who staged it.
  const keepV = await svc.listElementVersions(s.keep.id);
  assert.equal(keepV[0].changedBy, "Ben via Contour Console");
  const newV = await svc.listElementVersions(s.newId);
  assert.equal(newV[0].changedBy, "Ana via Contour Console");
});

test("Delete Change Set removes a draft outright and refuses a committed one", { skip }, async () => {
  const s = await seed();
  await cs.deleteChangeSet(s.set.id);
  assert.equal((await svc.pool.query("SELECT 1 FROM contour_change_set WHERE id = $1", [s.set.id])).rowCount, 0);
  assert.equal((await svc.pool.query("SELECT 1 FROM contour_staged_change WHERE change_set_id = $1", [s.set.id])).rowCount, 0);
  await assert.rejects(proj.retrieveSystemScopeThrough(s.sys.id, s.set.id), (e: unknown) => e instanceof errors.NoSuchChangeSet);
  await assert.rejects(cs.deleteChangeSet(s.set.id), (e: unknown) => e instanceof errors.NotFound);

  const t = await seed();
  await cs.commitChangeSet(t.set.id);
  await assert.rejects(cs.deleteChangeSet(t.set.id), (e: unknown) => e instanceof errors.NotADraft);
});

test("a projection of another System's Change Set reads the System as it is", { skip }, async () => {
  const s = await seed();
  const other = await svc.storeElement({ element: { name: `Other ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "x" } });
  const scope = await proj.retrieveSystemScopeThrough(other.id, s.set.id);
  assert.ok(scope.elements.every((e) => !e.change));
});
