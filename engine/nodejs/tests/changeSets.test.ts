// Change Sets (Functions: Open, Stage, Diff, Commit, Abandon, Mark Implemented, List Change Sets;
// Requirements: Draft Changes Never Affect Current State, Change Set Stays In One System, Change
// Set Commits Atomically, Commit Refuses Moved Baselines, Cascaded Writes Name Their Change Set,
// Definition Change Shows Its Impact).
//
// Needs a disposable PostgreSQL — never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc;
let cs: Cs;
let errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  errors = await import("../src/core/errors.js");
});

after(async () => {
  if (svc) await svc.pool.end();
});

const T = (t: string) => t as never;
const newSystem = () => svc.storeElement({
  element: { name: `CS ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "s" },
});
const stageEl = (changeSetId: string, payload: Record<string, unknown>, id?: string, extra: object = {}) =>
  cs.stageChange({ changeSetId, targetKind: "Element", operation: "store", id, payload, ...extra });
const taggedVersions = async (changeSetId: string) => (await svc.pool.query(
  "SELECT element_id, version FROM contour_element_version WHERE change_set_id = $1", [changeSetId])).rows;

test("staged changes stay out of the model until commit, then land together and tagged", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "Add ordering", ticket: "TICKET-1", openedBy: "tester" });
  assert.equal(set.status, "draft");

  // Staged referrer before its target: validity is decided on the merged state at commit.
  const comp = await stageEl(set.id, { name: "Orders", elementType: "Component", record: { description: "c", performs: ["Place Order"] } });
  const fn = await stageEl(set.id, { name: "Place Order", elementType: "Function", record: { description: "f", result: "Placed" } },
    undefined, { changeNote: "new function" });

  // Draft Never Read As Current.
  const seen = await svc.searchSpecifications({ systemId: sys.id });
  assert.deepEqual(seen.items.map((i) => i.name), [sys.name], "nothing staged is visible");
  assert.equal((await svc.retrieveElements([fn.targetId])).length, 0);

  const draft = await cs.diffChangeSet(set.id);
  assert.equal(draft.draft, true);
  assert.deepEqual(draft.changes.map((c) => [c.name, c.operation, c.changes[0]?.field, c.changes[0]?.kind]),
    [["Orders", "store", "element", "added"], ["Place Order", "store", "element", "added"]]);

  const listed = await cs.listChangeSets(sys.id);
  assert.deepEqual(listed[0].targets.map((t) => t.name), ["Orders", "Place Order"], "a draft advertises what it stages");

  const done = await cs.commitChangeSet(set.id, { committedBy: "tester" });
  assert.equal(done.status, "committed");
  const [c] = await svc.retrieveElements([comp.targetId]);
  assert.ok(c.relationships.some((r) => r.verb === "performs" && r.to_element_id === fn.targetId), "the reference resolved");

  const tagged = await taggedVersions(set.id);
  assert.ok(tagged.some((v) => v.element_id === fn.targetId) && tagged.some((v) => v.element_id === comp.targetId));
  const fnVersions = await svc.listElementVersions(fn.targetId);
  assert.equal(fnVersions[0].changeSetId, set.id);
  assert.equal(fnVersions[0].changeSetTitle, "Add ordering", "a version names the Change Set it belonged to");
  assert.equal(fnVersions[0].changeNote, "new function");
  assert.equal(fnVersions[0].changedBy, "tester");

  const applied = await cs.diffChangeSet(set.id);
  assert.equal(applied.draft, false);
  assert.deepEqual(new Set(applied.changes.map((x) => x.name)), new Set(["Orders", "Place Order"]));
  assert.deepEqual((await cs.listChangeSets(sys.id))[0].targets, [], "only drafts advertise targets");
});

test("a target that moved since staging blocks the whole commit", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Cancel Order", elementType: T("Function"), systemId: sys.id }, record: { description: "v1", result: "Cancelled" },
  });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "Reword cancel" });
  await stageEl(set.id, { name: "Cancel Order", elementType: "Function", record: { description: "by change set", result: "Cancelled" } }, fn.id);
  const extra = await stageEl(set.id, { name: "Refund", elementType: "Function", record: { description: "r", result: "Refunded" } });

  // Someone else writes the element directly in between.
  await svc.storeElement({
    element: { id: fn.id, name: "Cancel Order", elementType: T("Function"), systemId: sys.id }, record: { description: "direct", result: "Cancelled" },
  });
  await assert.rejects(cs.commitChangeSet(set.id), (e: unknown) =>
    e instanceof errors.BaselineMoved && e.moved.length === 1 && e.moved[0].id === fn.id
    && e.moved[0].baseVersion === 1 && e.moved[0].currentVersion === 2);

  assert.equal((await svc.retrieveElements([extra.targetId])).length, 0, "nothing was committed");
  const [now] = await svc.retrieveElements([fn.id]);
  assert.equal(now.record?.body.description, "direct");
  assert.equal((await cs.listChangeSets(sys.id))[0].changeSet.status, "draft", "the draft stays as it was");
});

test("restaging a target keeps the version it was first staged against", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Ship", elementType: T("Function"), systemId: sys.id }, record: { description: "v1", result: "Shipped" },
  });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "t" });
  await stageEl(set.id, { name: "Ship", elementType: "Function", record: { description: "a", result: "Shipped" } }, fn.id);
  await svc.storeElement({
    element: { id: fn.id, name: "Ship", elementType: T("Function"), systemId: sys.id }, record: { description: "other", result: "Shipped" },
  });
  const again = await stageEl(set.id, { name: "Ship", elementType: "Function", record: { description: "b", result: "Shipped" } }, fn.id);
  assert.equal(again.baseVersion, 1);
  await assert.rejects(cs.commitChangeSet(set.id), (e: unknown) => e instanceof errors.BaselineMoved);
});

test("a staged change that contradicts the metamodel rejects the whole commit", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "bad" });
  const good = await stageEl(set.id, { name: "Pay", elementType: "Function", record: { description: "p", result: "Paid" } });
  await stageEl(set.id, { name: "Ship Order", elementType: "Event", record: { description: "not past tense" } });
  await assert.rejects(cs.commitChangeSet(set.id), (e: unknown) =>
    e instanceof errors.ElementRejected && e.violations.some((v) => v.startsWith("Ship Order:")));
  assert.equal((await svc.retrieveElements([good.targetId])).length, 0, "all or nothing");
  assert.equal((await cs.listChangeSets(sys.id))[0].changeSet.status, "draft");
});

test("a Change Set stays in its System", { skip }, async () => {
  const a = await newSystem(), b = await newSystem();
  const inB = await svc.storeElement({
    element: { name: "Elsewhere", elementType: T("Function"), systemId: b.id }, record: { description: "x", result: "Done" },
  });
  const set = await cs.openChangeSet({ systemId: a.id, title: "t" });
  await assert.rejects(stageEl(set.id, { name: "Elsewhere", elementType: "Function", record: {} }, inB.id),
    (e: unknown) => e instanceof errors.OutsideChangeSetSystem);
  await assert.rejects(stageEl(set.id, { name: b.name, elementType: "System", record: {} }, b.id),
    (e: unknown) => e instanceof errors.OutsideChangeSetSystem);
  const own = await stageEl(set.id, { name: a.name, elementType: "System", record: { description: "reworded" } }, a.id);
  assert.equal(own.payload?.systemId, null);
  const placed = await stageEl(set.id, { name: "Here", elementType: "Function", systemId: b.id, record: {} });
  assert.equal(placed.payload?.systemId, a.id, "a new element is placed in the Change Set's System");
  await assert.rejects(cs.openChangeSet({ systemId: randomUUID(), title: "t" }), (e: unknown) => e instanceof errors.NotFound);
});

test("lifecycle: only drafts take changes, commit or abandon; only committed ones are implemented", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "t" });
  await assert.rejects(cs.markChangeSetImplemented(set.id), (e: unknown) => e instanceof errors.NotCommitted);
  await stageEl(set.id, { name: "Track", elementType: "Function", record: { description: "t", result: "Tracked" } });
  await cs.commitChangeSet(set.id);
  await assert.rejects(stageEl(set.id, { name: "Late", elementType: "Function", record: {} }), (e: unknown) => e instanceof errors.ChangeSetNotOpen);
  await assert.rejects(cs.commitChangeSet(set.id), (e: unknown) => e instanceof errors.NotADraft && e.status === "committed");
  await assert.rejects(cs.abandonChangeSet(set.id), (e: unknown) => e instanceof errors.NotADraft);
  const marked = await cs.markChangeSetImplemented(set.id, "abc1234");
  assert.deepEqual([marked.status, marked.revision], ["implemented", "abc1234"]);

  const other = await cs.openChangeSet({ systemId: sys.id, title: "dropped" });
  const staged = await stageEl(other.id, { name: "Never", elementType: "Function", record: { description: "n", result: "Done" } });
  const gone = await cs.abandonChangeSet(other.id);
  assert.equal(gone.status, "abandoned");
  assert.equal((await svc.pool.query("SELECT 1 FROM contour_staged_change WHERE change_set_id = $1", [other.id])).rowCount, 0);
  assert.equal((await svc.retrieveElements([staged.targetId])).length, 0);
  await assert.rejects(cs.diffChangeSet(randomUUID()), (e: unknown) => e instanceof errors.NotFound);
});

test("deletes and definition changes commit together, with impact across Systems", { skip }, async () => {
  const sys = await newSystem(), other = await newSystem();
  const rule = `Minimum ${randomUUID().slice(0, 8)}`;
  const ruleId = randomUUID();
  await svc.storeRequirement(ruleId, rule, "At least 10.", { home: { systemId: sys.id } });
  const user = await svc.storeElement({
    element: { name: "Checkout", elementType: T("Function"), systemId: sys.id },
    record: { description: "c", result: "Done", requirements: [rule] },
  });
  const old = await svc.storeElement({
    element: { name: "Old Report", elementType: T("Function"), systemId: sys.id }, record: { description: "o", result: "Done" },
  });

  const set = await cs.openChangeSet({ systemId: sys.id, title: "raise minimum" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Requirement", operation: "store", payload: { name: rule, description: "At least 20." } });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "delete", id: old.id });
  await assert.rejects(cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "delete", id: randomUUID() }),
    (e: unknown) => e instanceof errors.VersionConflict && e.currentVersion === 0);

  const draft = await cs.diffChangeSet(set.id);
  assert.deepEqual(draft.impact.map((i) => [i.name, i.systemName]), [["Checkout", sys.name]], "impact names the elements that reference it");
  assert.equal(draft.changes.find((c) => c.targetKind === "Requirement")?.changes[0].field, "description");

  await cs.commitChangeSet(set.id);
  assert.equal((await svc.retrieveRequirement(rule, { systemId: sys.id })).description, "At least 20.");
  assert.equal((await svc.retrieveElements([old.id])).length, 0);
  const defRows = (await svc.pool.query(
    "SELECT version FROM contour_definition_version WHERE definition_id = $1 AND change_set_id = $2", [ruleId, set.id])).rows;
  assert.deepEqual(defRows.map((r) => r.version), [2]);
  const applied = await cs.diffChangeSet(set.id);
  assert.deepEqual(applied.changes.map((c) => [c.name, c.operation]).sort(), [["Old Report", "delete"], [rule, "store"]].sort());
  assert.deepEqual(applied.impact.map((i) => i.id), [user.id]);
});

test("an element healed by the commit is versioned with the Change Set and shown as cascaded", { skip }, async () => {
  const sys = await newSystem();
  const comp = await svc.storeElement({
    element: { name: "Late Component", elementType: T("Component"), systemId: sys.id },
    record: { description: "c", performs: ["Late Function"] },
  });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "add late function" });
  await stageEl(set.id, { name: "Late Function", elementType: "Function", record: { description: "f", result: "Done" } });
  await cs.commitChangeSet(set.id);

  const versions = await svc.listElementVersions(comp.id);
  assert.deepEqual([versions[0].version, versions[0].changeSetId], [2, set.id]);
  const applied = await cs.diffChangeSet(set.id);
  const healed = applied.changes.find((c) => c.id === comp.id);
  assert.equal(healed?.cascaded, true);
  assert.ok(healed?.changes.some((c) => c.field === "relationships" && c.kind === "added"));
});

// --- Preview Change Set (Requirements: Preview Validates The Merged State, Draft Changes Never
// Affect Current State; Guardrail: Read-only function).

test("a preview applies the draft as commit would, keeps nothing and says it would commit", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "preview me" });
  const fn = await stageEl(set.id, { name: "Quote", elementType: "Function", record: { description: "q", result: "Quoted" } });

  const p = await cs.previewChangeSet(set.id);
  assert.equal(p.draft, true);
  assert.equal(p.wouldCommit, true);
  assert.deepEqual([p.moved, p.rejected, p.contradictions], [[], [], []]);
  assert.ok(p.gaps.some((g) => g.finding.includes("Quote")), "a Function no Component performs is a gap it would open");
  assert.equal(p.changes[0].name, "Quote");

  assert.equal((await svc.retrieveElements([fn.targetId])).length, 0, "nothing kept");
  assert.equal((await svc.pool.query("SELECT 1 FROM contour_element_version WHERE element_id = $1", [fn.targetId])).rowCount, 0);
  assert.equal((await cs.listChangeSets(sys.id))[0].changeSet.status, "draft");
  assert.equal((await cs.commitChangeSet(set.id)).status, "committed", "and commit then agrees");
});

test("a preview names every reason the commit would be refused at once", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Bill", elementType: T("Function"), systemId: sys.id }, record: { description: "v1", result: "Billed" },
  });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "two problems" });
  await stageEl(set.id, { name: "Bill", elementType: "Function", record: { description: "cs", result: "Billed" } }, fn.id);
  await stageEl(set.id, { name: "Send Invoice", elementType: "Event", record: { description: "not past tense" } });
  await stageEl(set.id, { name: "Collect", elementType: "Function", record: { description: "ok", result: "Collected" } });
  await svc.storeElement({
    element: { id: fn.id, name: "Bill", elementType: T("Function"), systemId: sys.id }, record: { description: "direct", result: "Billed" },
  });

  const p = await cs.previewChangeSet(set.id);
  assert.equal(p.wouldCommit, false);
  assert.deepEqual(p.moved.map((m) => [m.name, m.baseVersion, m.currentVersion]), [["Bill", 1, 2]]);
  assert.ok(p.rejected.some((v) => v.startsWith("Send Invoice:")));
  assert.ok(p.gaps.some((g) => g.finding.includes("Collect")), "the changes that would apply are still checked");
  const [now] = await svc.retrieveElements([fn.id]);
  assert.equal(now.record?.body.description, "direct", "nothing kept");
  await assert.rejects(cs.commitChangeSet(set.id), (e: unknown) => e instanceof errors.BaselineMoved);
});

test("previewing a Change Set that is no longer a draft shows it as committed", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "done" });
  await stageEl(set.id, { name: "Settle", elementType: "Function", record: { description: "s", result: "Settled" } });
  await cs.commitChangeSet(set.id);
  const p = await cs.previewChangeSet(set.id);
  assert.deepEqual([p.draft, p.wouldCommit], [false, null]);
  assert.equal(p.changes[0].name, "Settle");
  await assert.rejects(cs.previewChangeSet(randomUUID()), (e: unknown) => e instanceof errors.NotFound);
});

test("a contradiction the System already had does not block an unrelated commit", { skip }, async () => {
  const sys = await newSystem();
  // Validation refuses to store a contradiction, so seed one directly — the shape of a model stored
  // before a rule existed: an Event whose name is not past tense.
  const legacy = randomUUID();
  await svc.pool.query(
    "INSERT INTO contour_element (id, name, version, system_id, element_type) VALUES ($1, 'Ship Order', 1, $2, 'Event')",
    [legacy, sys.id]);
  await svc.pool.query("INSERT INTO contour_record (id, element_id, body) VALUES ($1, $2, '{}'::jsonb)", [randomUUID(), legacy]);

  const set = await cs.openChangeSet({ systemId: sys.id, title: "unrelated" });
  await stageEl(set.id, { name: "Invoice", elementType: "Function", record: { description: "i", result: "Invoiced" } });
  const p = await cs.previewChangeSet(set.id);
  assert.equal(p.wouldCommit, true);
  assert.deepEqual(p.contradictions, [], "only contradictions the Change Set introduces are reported");
  assert.equal((await cs.commitChangeSet(set.id)).status, "committed");
});
