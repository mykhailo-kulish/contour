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
    if (String((r.record?.body as { description?: string })?.description ?? "").startsWith("Lets customers place, change and follow orders")) { systemId = i.id; break; }
  }
  systemId ??= (await sample.loadSampleModel()).systemId;
});
after(async () => { if (svc) await svc.pool.end(); });

test("the sample model loads only into an empty engine, and can be turned off", { skip }, async () => {
  assert.equal(await sample.loadSampleModelIfEmpty({ CONTOUR_SAMPLE_MODEL: "0" } as never), false);
  assert.equal(await sample.loadSampleModelIfEmpty({} as never), false); // a System is stored already
});

test("System Home: the one contradiction comes first, then gaps with both next steps, each naming what it touches", { skip }, async () => {
  const h = await home.systemHome(systemId);
  assert.equal(h.system.name, "Order Management");
  assert.equal(h.counts.wrong, 1);
  assert.equal(h.queue[0].kind, "wrong");
  assert.deepEqual(h.queue[0].affects.map((a) => a.name).sort(), ["Cancel Order", "Order"]);
  const gaps = h.queue.filter((q) => q.kind === "gap");
  assert.ok(gaps.length >= 4);
  assert.ok(gaps.filter((g) => g.rule !== "Bundle applied by nothing").every((g) => g.topDown && g.bottomUp));
  assert.match(h.verdict, /contradicts itself in 1 place/);
});

test("System Home: complete is the elements no finding names; an unapplied Bundle is counted and queued", { skip }, async () => {
  const h = await home.systemHome(systemId);
  const flagged = new Set(h.queue.flatMap((q) => q.affects.filter((a) => a.kind === "element").map((a) => a.id)));
  assert.equal(h.counts.complete, h.counts.total - flagged.size);
  assert.equal(h.counts.unusedBundles, 1);
  const b = h.queue.find((q) => q.rule === "Bundle applied by nothing")!;
  assert.deepEqual(b.affects.map((a) => [a.kind, a.name]), [["bundle", "Retention Policy"]]);
});

test("System Home: Change Sets, baselines that are recorded, and Connected Systems", { skip }, async () => {
  const h = await home.systemHome(systemId);
  assert.deepEqual(h.changeSets.active.map((c) => c.title), ["Add refund window"]);
  assert.ok(h.changeSets.recent.some((c) => c.title === "Add Warehouse Clerk" && c.status === "committed"));
  const by = Object.fromEntries(h.baselines.map((b) => [b.component, b]));
  assert.ok(by["Order Service"].revision);
  assert.equal(by["Notifier"].revision, null); // no baseline is said, never assumed
  assert.deepEqual(h.connected.map((c) => [c.name, c.relation, c.halfOpen]), [["Payments", "depends on", false]]);
});

test("System Home reads through a draft: the verdict is what committing it would make", { skip }, async () => {
  const h = await home.systemHome(systemId);
  const draftId = h.changeSets.active[0].id;
  const through = await home.systemHome(systemId, draftId);
  assert.deepEqual(through.draft, { id: draftId, title: "Add refund window" });
  assert.ok(through.counts.total >= h.counts.total); // the draft adds a Function
});

test("System Home refuses what is not a System, and a missing Change Set", { skip }, async () => {
  const { randomUUID } = await import("node:crypto");
  await assert.rejects(home.systemHome(randomUUID()), { name: "NotFound" });
  await assert.rejects(home.systemHome(systemId, randomUUID()), { name: "NoSuchChangeSet" });
});
