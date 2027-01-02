// View System Home and the sample model. Needs a disposable PostgreSQL (CONTOUR_TEST_DATABASE_URL).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";
type Svc = typeof import("../src/core/service.js");
type Home = typeof import("../src/core/home.js");
type Sample = typeof import("../src/core/sample.js");
let svc: Svc, home: Home, sample: Sample, systemId: string;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  home = await import("../src/core/home.js");
  sample = await import("../src/core/sample.js");
  // The sample is loaded once into this disposable database and found again on later runs by its description.
  const found = await svc.searchSpecifications({ name: "Order Management", elementType: "System" } as never);
  for (const i of found.items as Array<{ id: string; name: string; elementType: string }>) {
    if (i.elementType !== "System") continue;
    const r = await svc.retrieveElement(i.id);
    if (String((r.record?.body as { description?: string })?.description ?? "").startsWith("Takes customers' orders and carries them")) { systemId = i.id; break; }
  }
  systemId ??= (await sample.loadSampleModel()).systemId;
});
after(async () => { if (svc) await svc.pool.end(); });

test("the sample model loads only into an empty engine, and can be turned off", { skip }, async () => {
  assert.equal(await sample.loadSampleModelIfEmpty({ CONTOUR_SAMPLE_MODEL: "0" } as never), false);
  assert.equal(await sample.loadSampleModelIfEmpty({} as never), false); // a System is stored already
});

test("the sample model is complete: every System checks clean and every Component says what it needs to", { skip }, async () => {
  const { checkModel } = await import("../src/core/checkModel.js");
  const h = await home.systemHome(systemId);
  assert.deepEqual(await checkModel(systemId), { contradictions: [], gaps: [] });
  for (const c of h.connected) assert.deepEqual(await checkModel(c.id), { contradictions: [], gaps: [] }, c.name);
  assert.equal(h.counts.complete, h.counts.total);
  assert.equal(h.counts.unusedBundles, 0);
  const types = new Set((await svc.retrieveSystemScope(systemId) as { elements: Array<{ elementType: string }> }).elements.map((e) => e.elementType));
  for (const t of ["Component", "Function", "Interface", "DataObject", "Event", "Actor"]) assert.ok(types.has(t), t);
});

test("System Home: Change Sets, baselines that are recorded, and Connected Systems", { skip }, async () => {
  const h = await home.systemHome(systemId);
  assert.deepEqual(h.changeSets.active.map((c) => c.title), ["Add cancellation window"]);
  const status = Object.fromEntries(h.changeSets.recent.map((c) => [c.title, c.status]));
  assert.equal(status["Retry a shipment message once"], "committed");
  assert.equal(status["Say when an order was placed"], "implemented");
  const by = Object.fromEntries(h.baselines.map((b) => [b.component, b]));
  assert.equal(by["order-service"].revision, "9f3c2ab"); // the merge that implemented a Change Set
  assert.equal(by["notification-service"].revision, null); // no baseline is said, never assumed
  assert.deepEqual(h.connected.map((c) => [c.name, c.relation, c.halfOpen]).sort(), [["Billing", "used by", false], ["Inventory", "depends on", false]]);
});

test("System Home reads through a draft: the verdict is what committing it would make", { skip }, async () => {
  const h = await home.systemHome(systemId);
  const draftId = h.changeSets.active[0].id;
  const through = await home.systemHome(systemId, draftId);
  assert.deepEqual(through.draft, { id: draftId, title: "Add cancellation window" });
  assert.equal(through.counts.wrong, 0);
});

test("System Home: a contradiction comes first, then gaps with both next steps; an unapplied Bundle is queued", { skip }, async () => {
  const { randomUUID } = await import("node:crypto");
  const bun = await import("../src/core/bundles.js");
  const store = (name: string, elementType: string, record: Record<string, unknown>, sysId?: string) =>
    svc.storeElement({ element: { name, elementType: elementType as never, ...(sysId ? { systemId: sysId } : {}) }, record });
  const sys = await store(`Broken ${randomUUID().slice(0, 8)}`, "System", { description: "s" });
  await store("Note", "DataObject", { description: "d" }, sys.id);
  await store("Edit Note", "Function", { description: "f", steps: [{ modifies: "Note" }], result: "Edited" }, sys.id);
  await store("Notes", "Component", { description: "owns the note", owns: ["Note"] }, sys.id);
  await store("Editor", "Component", { description: "edits another's note", performs: ["Edit Note"] }, sys.id);
  await svc.storeRequirement(randomUUID(), "Kept", "Notes are kept.", { home: { systemId: sys.id } } as never);
  await bun.storeBundle({ name: "Unused", description: "Applied by nothing.", systemId: sys.id, requirements: ["Kept"] });
  const h = await home.systemHome(sys.id);
  assert.equal(h.counts.wrong, 1);
  assert.equal(h.queue[0].kind, "wrong");
  assert.deepEqual(h.queue[0].affects.map((a) => a.name).sort(), ["Edit Note", "Note"]);
  const gaps = h.queue.filter((q) => q.kind === "gap");
  assert.ok(gaps.filter((g) => g.rule !== "Bundle applied by nothing").every((g) => g.topDown && g.bottomUp));
  assert.match(h.verdict, /contradicts itself in 1 place/);
  const flagged = new Set(h.queue.flatMap((q) => q.affects.filter((a) => a.kind === "element").map((a) => a.id)));
  assert.equal(h.counts.complete, h.counts.total - flagged.size);
  assert.equal(h.counts.unusedBundles, 1);
  const unused = h.queue.find((q) => q.rule === "Bundle applied by nothing")!;
  assert.deepEqual(unused.affects.map((a) => [a.kind, a.name]), [["bundle", "Unused"]]);
});

test("System Home refuses what is not a System, and a missing Change Set", { skip }, async () => {
  const { randomUUID } = await import("node:crypto");
  await assert.rejects(home.systemHome(randomUUID()), { name: "NotFound" });
  await assert.rejects(home.systemHome(systemId, randomUUID()), { name: "NoSuchChangeSet" });
});
