// Version history (Requirements: Every Version Carries Its Own Provenance, Version History Is
// Complete, Deleted Elements Keep Their History, Stale Writes Are Refused, Cascaded Writes Name
// Their Change Set; Guardrail: History Is Append Only).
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

const versionRows = async (id: string) =>
  (await svc.pool.query(
    `SELECT version, body, change_note, changed_by, authored_at, name, element_type, system_id,
            relationships, deleted
     FROM contour_element_version WHERE element_id = $1 ORDER BY version`, [id])).rows;

async function newSystem() {
  return svc.storeElement({
    element: { name: `History ${randomUUID().slice(0, 8)}`, elementType: "System" as never },
    record: { description: "test" }, changeNote: "system created",
  });
}

test("every write records the version it created, with its own note", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Place Order", elementType: "Function" as never, systemId: sys.id },
    record: { description: "first", result: "Placed" }, changeNote: "created", changedBy: "tester",
  });
  await svc.storeElement({
    element: { id: fn.id, name: "Place Order", elementType: "Function" as never, systemId: sys.id },
    record: { description: "second", result: "Placed" }, changeNote: "reworded", changedBy: "tester",
  });

  const rows = await versionRows(fn.id);
  assert.deepEqual(rows.map((r) => r.version), [1, 2], "the current version has its own row");
  assert.equal(rows[0].change_note, "created", "version 1 keeps the note of the write that made it");
  assert.equal(rows[1].change_note, "reworded");
  assert.equal(rows[1].body.description, "second");
  assert.equal(rows[1].name, "Place Order");
  assert.equal(rows[1].element_type, "Function");
  assert.equal(rows[1].system_id, sys.id);
  assert.ok(rows.every((r) => r.authored_at instanceof Date && r.changed_by === "tester" && r.deleted === false));

  const listed = await svc.listElementVersions(fn.id);
  assert.deepEqual(listed.map((v) => [v.version, v.current, v.changeNote]), [[2, true, "reworded"], [1, false, "created"]]);
});

test("a version records the element's outgoing relationships", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Ship", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Shipped" },
  });
  const comp = await svc.storeElement({
    element: { name: "Shipping", elementType: "Component" as never, systemId: sys.id },
    record: { description: "c", performs: ["Ship"] },
  });
  const [row] = await versionRows(comp.id);
  assert.deepEqual(row.relationships, [{ verb: "performs", toElementId: fn.id }]);
});

test("a stale write is refused and nothing is written", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Cancel Order", elementType: "Function" as never, systemId: sys.id },
    record: { description: "v1", result: "Cancelled" },
  });
  const write = (description: string, expectedVersion: number) => svc.storeElement({
    element: { id: fn.id, name: "Cancel Order", elementType: "Function" as never, systemId: sys.id },
    record: { description, result: "Cancelled" }, expectedVersion,
  });
  await write("v2 by A", 1); // A read v1 and saves
  await assert.rejects(write("v2 by B", 1), (e: unknown) =>
    e instanceof errors.VersionConflict && e.currentVersion === 2);

  const [now] = await svc.retrieveElements([fn.id]);
  assert.equal(now.element.version, 2);
  assert.equal(now.record?.body.description, "v2 by A", "B did not overwrite A");
  assert.equal((await versionRows(fn.id)).length, 2, "no version row for the refused write");
});

test("expected version 0 means the element must not exist yet", { skip }, async () => {
  const sys = await newSystem();
  const id = randomUUID();
  const store = () => svc.storeElement({
    element: { id, name: "Refund", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Refunded" }, expectedVersion: 0,
  });
  await store();
  await assert.rejects(store(), (e: unknown) => e instanceof errors.VersionConflict && e.currentVersion === 1);
});

test("deleting an element keeps its history and a re-created id continues it", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Archive", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Archived" },
  });
  await assert.rejects(svc.deleteElement(fn.id, { expectedVersion: 7 }),
    (e: unknown) => e instanceof errors.VersionConflict && e.currentVersion === 1);
  assert.equal(await svc.deleteElement(fn.id, { changeNote: "retired", changedBy: "tester", expectedVersion: 1 }), true);
  assert.equal(await svc.deleteElement(fn.id), false, "already absent");

  const rows = await versionRows(fn.id);
  assert.deepEqual(rows.map((r) => [r.version, r.deleted]), [[1, false], [2, true]]);
  assert.equal(rows[1].change_note, "retired");
  assert.equal(rows[1].body.description, "f", "the final version carries the last body");
  const listed = await svc.listElementVersions(fn.id);
  assert.equal(listed.length, 2, "a deleted element's history is still listed");
  assert.ok(listed.every((v) => !v.current));

  const again = await svc.storeElement({
    element: { id: fn.id, name: "Archive", elementType: "Function" as never, systemId: sys.id },
    record: { description: "back", result: "Archived" },
  });
  assert.equal(again.version, 3, "history continues instead of colliding at version 1");
});

test("a healed dependent is versioned with the note of the write that healed it", { skip }, async () => {
  const sys = await newSystem();
  const comp = await svc.storeElement({
    element: { name: "Late Component", elementType: "Component" as never, systemId: sys.id },
    record: { description: "c", performs: ["Late Function"] },
  });
  await svc.storeElement({
    element: { name: "Late Function", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Done" }, changeNote: "TICKET-1 add late function", changedBy: "tester",
  });
  const rows = await versionRows(comp.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].change_note, "TICKET-1 add late function");
  assert.equal(rows[1].changed_by, "tester");
});

test("definitions record every version, refuse stale writes and keep history on delete", { skip }, async () => {
  const name = `Orders Have A Minimum ${randomUUID().slice(0, 8)}`;
  const id = randomUUID();
  const home = { systemId: (await newSystem()).id };
  const r1 = await svc.storeRequirement(id, name, "At least 10.", { changeNote: "added", changedBy: "tester", expectedVersion: 0, home });
  assert.equal(r1.version, 1);
  await svc.storeRequirement(id, name, "At least 20.", { changeNote: "raised", expectedVersion: 1, home });
  await assert.rejects(svc.storeRequirement(id, name, "At least 30.", { expectedVersion: 1, home }),
    (e: unknown) => e instanceof errors.VersionConflict && e.currentVersion === 2);
  assert.equal((await svc.retrieveRequirement(name, home)).description, "At least 20.");

  assert.equal(await svc.deleteRequirement(name, home, { changeNote: "dropped", expectedVersion: 2 }), true);
  const rows = (await svc.pool.query(
    `SELECT version, description, change_note, changed_by, name, deleted, authored_at
     FROM contour_definition_version WHERE definition_id = $1 ORDER BY version`, [id])).rows;
  assert.deepEqual(rows.map((r) => [r.version, r.description, r.change_note, r.deleted]), [
    [1, "At least 10.", "added", false],
    [2, "At least 20.", "raised", false],
    [3, "At least 20.", "dropped", true],
  ]);
  assert.equal(rows[0].changed_by, "tester");
  assert.ok(rows.every((r) => r.name === name && r.authored_at instanceof Date));
});

test("a referenced definition is still not deletable", { skip }, async () => {
  const sys = await newSystem();
  const name = `Guarded ${randomUUID().slice(0, 8)}`;
  await svc.storeGuardrail(randomUUID(), name, "Stay inside.", { home: { systemId: sys.id } });
  await svc.storeElement({
    element: { name: "Guarded Function", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Done", guardrails: [name] },
  });
  await assert.rejects(svc.deleteGuardrail(name, { systemId: sys.id }), (e: unknown) => e instanceof errors.StillReferenced);
  assert.ok(await svc.retrieveGuardrail(name, { systemId: sys.id }));
});
