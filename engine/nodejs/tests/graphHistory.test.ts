// Export Graph in history mode (Requirements: Diagram Shows A Change Set's Delta, Change Marks
// Derive From Recorded Versions). Needs a disposable PostgreSQL — see storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type Gh = typeof import("../src/core/graphHistory.js");
type Render = typeof import("../src/core/render.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc, cs: Cs, gh: Gh, render: Render, errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  gh = await import("../src/core/graphHistory.js");
  render = await import("../src/core/render.js");
  errors = await import("../src/core/errors.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
const stage = (changeSetId: string, payload: Record<string, unknown>, id?: string) =>
  cs.stageChange({ changeSetId, targetKind: "Element", operation: "store", id, payload });

// A System with a Component performing two Functions; returns ids.
async function seed() {
  const sys = await svc.storeElement({ element: { name: `GH ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "s" } });
  const keep = await svc.storeElement({ element: { name: "Keep", elementType: T("Function"), systemId: sys.id }, record: { description: "k", result: "Kept" } });
  const old = await svc.storeElement({ element: { name: "Old", elementType: T("Function"), systemId: sys.id }, record: { description: "o", result: "Done" } });
  const comp = await svc.storeElement({ element: { name: "Core", elementType: T("Component"), systemId: sys.id }, record: { description: "c", performs: ["Keep", "Old"] } });
  return { sys, keep, old, comp };
}

// One Change Set: add "New" (performed by Core), remove "Old", reword "Keep".
async function stageDelta(s: Awaited<ReturnType<typeof seed>>) {
  const set = await cs.openChangeSet({ systemId: s.sys.id, title: "rework" });
  const neu = await stage(set.id, { name: "New", elementType: "Function", record: { description: "n", result: "Made" } });
  await stage(set.id, { name: "Keep", elementType: "Function", record: { description: "reworded", result: "Kept" } }, s.keep.id);
  await stage(set.id, { name: "Core", elementType: "Component", record: { description: "c", performs: ["Keep", "New"] } }, s.comp.id);
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "delete", id: s.old.id });
  return { set, newId: neu.targetId };
}

const markOf = (g: { nodes: { id: string; change?: string }[] }, id: string) => g.nodes.find((n) => n.id === id)?.change ?? "none";
const edgeMark = (g: { edges: { from: string; to: string; verb: string; change?: string }[] }, from: string, to: string, verb: string) =>
  g.edges.find((e) => e.from === from && e.to === to && e.verb === verb)?.change ?? (g.edges.some((e) => e.from === from && e.to === to && e.verb === verb) ? "none" : "absent");

for (const mode of ["draft", "committed"] as const) {
  test(`a ${mode} Change Set marks added, removed and changed elements and relationships`, { skip }, async () => {
    const s = await seed();
    const { set, newId } = await stageDelta(s);
    if (mode === "committed") await cs.commitChangeSet(set.id);

    const g = await gh.exportGraphWithChanges(s.sys.id, set.id);
    assert.equal(g.changeSet?.status, mode);
    assert.equal(markOf(g, newId), "added");
    assert.equal(markOf(g, s.old.id), "removed", "a removed element is put back, marked");
    assert.equal(g.nodes.find((n) => n.id === s.old.id)?.name, "Old");
    assert.equal(markOf(g, s.keep.id), "changed");
    assert.equal(markOf(g, s.comp.id), "changed", "its record's performs list changed");
    assert.equal(markOf(g, s.sys.id), "none");
    assert.equal(edgeMark(g, s.comp.id, newId, "performs"), "added");
    assert.equal(edgeMark(g, s.comp.id, s.old.id, "performs"), "removed");
    assert.equal(edgeMark(g, s.comp.id, s.keep.id, "performs"), "none");
    if (mode === "committed") assert.equal(g.movedSince, 0);
    else assert.equal(g.movedSince, undefined);
  });
}

test("a draft's history graph keeps nothing, and the plain graph is unchanged", { skip }, async () => {
  const s = await seed();
  const { set, newId } = await stageDelta(s);
  const plainBefore = await render.exportGraph(s.sys.id);
  await gh.exportGraphWithChanges(s.sys.id, set.id);
  const plainAfter = await render.exportGraph(s.sys.id);
  assert.deepEqual(plainAfter, plainBefore);
  assert.ok(!plainAfter.nodes.some((n) => n.id === newId));
  assert.ok(plainAfter.nodes.every((n) => !("change" in n)));
  assert.equal((await svc.pool.query("SELECT 1 FROM contour_element_version WHERE change_set_id = $1", [set.id])).rowCount, 0);
});

test("an element's own graph shows a removed neighbour, and a removed focus still renders", { skip }, async () => {
  const s = await seed();
  const { set } = await stageDelta(s);
  await cs.commitChangeSet(set.id);
  const g = await gh.exportGraphWithChanges(s.comp.id, set.id);
  assert.equal(markOf(g, s.old.id), "removed");
  assert.equal(edgeMark(g, s.comp.id, s.old.id, "performs"), "removed");

  const gone = await gh.exportGraphWithChanges(s.old.id, set.id);
  assert.equal(markOf(gone, s.old.id), "removed");
  assert.equal(edgeMark(gone, s.comp.id, s.old.id, "performs"), "removed", "the incoming edge lost with the removal");
  assert.ok(gone.nodes.some((n) => n.id === s.comp.id));
});

test("later changes are counted, and unknown Change Sets are refused", { skip }, async () => {
  const s = await seed();
  const { set } = await stageDelta(s);
  await cs.commitChangeSet(set.id);
  await svc.storeElement({ element: { id: s.keep.id, name: "Keep", elementType: T("Function"), systemId: s.sys.id }, record: { description: "again", result: "Kept" } });
  assert.equal((await gh.exportGraphWithChanges(s.sys.id, set.id)).movedSince, 1);
  await assert.rejects(gh.exportGraphWithChanges(s.sys.id, randomUUID()), (e: unknown) => e instanceof errors.NoSuchChangeSet);
});

test("Change Sets can be listed by the elements they touched", { skip }, async () => {
  const s = await seed();
  const { set, newId } = await stageDelta(s);
  const other = await cs.openChangeSet({ systemId: s.sys.id, title: "elsewhere" });
  await stage(other.id, { name: "Unrelated", elementType: "Function", record: { description: "u", result: "Done" } });
  const touchingKeep = await cs.listChangeSets(s.sys.id, null, [s.keep.id]);
  assert.deepEqual(touchingKeep.map((x) => x.changeSet.id), [set.id], "a draft touching it via staging");
  await cs.commitChangeSet(set.id);
  assert.deepEqual((await cs.listChangeSets(s.sys.id, null, [newId])).map((x) => x.changeSet.id), [set.id], "and once committed, via its versions");
  assert.equal((await cs.listChangeSets(s.sys.id)).length, 2);
});

test("a removed step is drawn as a removed relationship to its still-existing target", { skip }, async () => {
  const sys = await svc.storeElement({ element: { name: `GH step ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "s" } });
  await svc.storeElement({ element: { name: "Kept Check", elementType: T("Function"), systemId: sys.id }, record: { description: "k", result: "Ok" } });
  const dropped = await svc.storeElement({ element: { name: "Dropped Check", elementType: T("Function"), systemId: sys.id }, record: { description: "d", result: "Ok" } });
  const caller = await svc.storeElement({
    element: { name: "Run Checks", elementType: T("Function"), systemId: sys.id },
    record: { description: "r", result: "Done", steps: [{ calls: "Kept Check" }, { calls: "Dropped Check" }] },
  });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "stop calling Dropped Check" });
  await stage(set.id, { name: "Run Checks", elementType: "Function", record: { description: "r", result: "Done", steps: [{ calls: "Kept Check" }] } }, caller.id);
  for (const mode of ["draft", "committed"]) {
    if (mode === "committed") await cs.commitChangeSet(set.id);
    const g = await gh.exportGraphWithChanges(caller.id, set.id);
    assert.equal(markOf(g, caller.id), "changed", mode);
    assert.equal(markOf(g, dropped.id), "none", `${mode}: the target still exists, so it is context, not removed`);
    assert.equal(edgeMark(g, caller.id, dropped.id, "calls"), "removed", `${mode}: the removed step is drawn`);
  }
});
