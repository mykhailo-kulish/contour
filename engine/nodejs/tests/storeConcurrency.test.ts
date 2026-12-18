// Concurrent Store Element against a shared neighbourhood (Requirements: Concurrent Writes Never
// Deadlock, Healing Rewrites Only What Changes).
//
// Needs a disposable PostgreSQL — never point this at a shared database. Set
// CONTOUR_TEST_DATABASE_URL, e.g.:
//   docker run -d --rm --name contour-test -e POSTGRES_USER=contour -e POSTGRES_PASSWORD=contour \
//     -e POSTGRES_DB=contour -p 55432:5432 postgres:16-alpine
//   CONTOUR_TEST_DATABASE_URL=postgresql://contour:contour@localhost:55432/contour npm test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
let svc: Svc;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url; // db.ts builds its pool from this at import time
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
});

after(async () => {
  if (svc) await svc.pool.end();
});

const FN_COUNT = 8;
const fnName = (i: number) => `Shared Function ${i}`;

// A System whose Interface, Actor, Component and caller Functions all name FN_COUNT Functions that
// do not exist yet — the shape of a neighbour System stubbed before its Functions are modelled.
async function seedNeighbourhood(tag: string) {
  const sys = await svc.storeElement({
    element: { name: `Concurrency ${tag}`, elementType: "System" as never },
    record: { description: "test" },
  });
  const systemId = sys.id;
  const names = Array.from({ length: FN_COUNT }, (_, i) => fnName(i));
  const exposes = Object.fromEntries(names.map((n) => [n, { operation: `op ${n}` }]));
  await svc.storeElement({
    element: { name: "Caller", elementType: "Actor" as never, systemId },
    record: { description: "caller", uses: names },
  });
  const iface = await svc.storeElement({
    element: { name: "Shared API", elementType: "Interface" as never, systemId },
    record: { description: "api", serves: "Caller", exposes },
  });
  const comp = await svc.storeElement({
    element: { name: "Shared Component", elementType: "Component" as never, systemId },
    record: { description: "component", performs: names },
  });
  const callers = [];
  for (let k = 0; k < 3; k++) {
    callers.push(await svc.storeElement({
      element: { name: `Calling Function ${k}`, elementType: "Function" as never, systemId },
      record: {
        description: "calls every shared function",
        result: "Done",
        steps: names.map((n) => ({ uses: `Shared API / ${n}` })),
      },
    }));
  }
  return { systemId, iface, comp, callers, names };
}

const storeFn = (systemId: string, i: number, id?: string, description = "shared") =>
  svc.storeElement({
    element: { id, name: fnName(i), elementType: "Function" as never, systemId },
    record: { description, result: "Done" },
  });

test("concurrent stores of Functions with shared dependents do not deadlock", { skip }, async () => {
  const { systemId, iface, comp, callers, names } = await seedNeighbourhood(randomUUID().slice(0, 8));

  // Round 1: every Function created at once; each one heals the same Interface, Actor, Component
  // and callers.
  const created = await Promise.all(names.map((_, i) => storeFn(systemId, i)));
  const fnIds = new Set(created.map((f) => f.id));

  // Healing still resolves every forward reference.
  const [ifaceNow] = await svc.retrieveElements([iface.id]);
  const exposed = ifaceNow.relationships.filter((r) => r.verb === "exposes" && r.from_element_id === iface.id);
  assert.deepEqual(new Set(exposed.map((r) => r.to_element_id)), fnIds);
  const [compNow] = await svc.retrieveElements([comp.id]);
  assert.equal(compNow.relationships.filter((r) => r.verb === "performs" && r.from_element_id === comp.id).length, FN_COUNT);
  for (const c of callers) {
    const [cNow] = await svc.retrieveElements([c.id]);
    const uses = cNow.relationships.filter((r) => r.verb === "uses" && r.from_element_id === c.id);
    assert.deepEqual(new Set(uses.map((r) => r.to_element_id)), fnIds, `${c.name} uses every shared Function`);
  }

  // Round 2: re-store every Function at once with a changed description — the realistic
  // "enrich the stubs" pass. Nothing in the neighbourhood needs healing any more.
  const versionsBefore = new Map(
    (await svc.retrieveElements([iface.id, comp.id, ...callers.map((c) => c.id)]))
      .map((e) => [e.element.id, e.element.version]));
  await Promise.all(created.map((f, i) => storeFn(systemId, i, f.id, "enriched")));
  const after2 = await svc.retrieveElements([...versionsBefore.keys()]);
  for (const e of after2) {
    assert.equal(e.element.version, versionsBefore.get(e.element.id),
      `${e.element.name} must not be re-stored when its references are already resolved`);
  }
});

test("a dependent whose reference is unresolved is still healed", { skip }, async () => {
  const sys = await svc.storeElement({
    element: { name: `Healing ${randomUUID().slice(0, 8)}`, elementType: "System" as never },
    record: { description: "test" },
  });
  const comp = await svc.storeElement({
    element: { name: "Late Component", elementType: "Component" as never, systemId: sys.id },
    record: { description: "c", performs: ["Late Function"] },
  });
  const fn = await svc.storeElement({
    element: { name: "Late Function", elementType: "Function" as never, systemId: sys.id },
    record: { description: "f", result: "Done" },
  });
  const [c] = await svc.retrieveElements([comp.id]);
  assert.ok(c.relationships.some((r) => r.verb === "performs" && r.to_element_id === fn.id));
  assert.equal(c.element.version, 2, "healed exactly once");
});

// Healing is only looked for when it can be needed (Requirement: Healing Rewrites Only What
// Changes): an update that keeps the name and System examines no dependent, however many elements
// name it; a rename still heals.
test("an unchanged-name update examines no dependent; a rename still heals", { skip }, async () => {
  const pg = (await import("pg")).default;
  const sys = await svc.storeElement({
    element: { name: `Heal Scope ${randomUUID().slice(0, 8)}`, elementType: "System" as never },
    record: { description: "test" },
  });
  const names = Array.from({ length: 30 }, (_, i) => `Named ${i}`);
  for (const n of names) {
    await svc.storeElement({ element: { name: n, elementType: "Function" as never, systemId: sys.id }, record: { description: "f", result: "Done" } });
  }
  // A big referrer: a Component naming all 30 Functions, plus a dependent waiting for "Renamed".
  const comp = await svc.storeElement({
    element: { name: "Big Component", elementType: "Component" as never, systemId: sys.id },
    record: { description: "c", performs: [...names, "Renamed"] },
  });
  const target = (await svc.searchSpecifications({ systemId: sys.id, exactName: "Named 0" })).items[0];

  let queries = 0;
  const orig = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...a: unknown[]) { queries++; return (orig as (...x: unknown[]) => unknown).apply(this, a); } as never;
  try {
    await svc.storeElement({
      element: { id: target.id, name: "Named 0", elementType: "Function" as never, systemId: sys.id },
      record: { description: "reworded", result: "Done" },
    });
  } finally { pg.Client.prototype.query = orig; }
  assert.ok(queries < 25, `an unchanged-name update issued ${queries} queries; it must not re-resolve the Component's 31 names`);
  const [compNow] = await svc.retrieveElements([comp.id]);
  assert.equal(compNow.element.version, comp.version, "the referrer is untouched");

  // Renaming to the name the Component is waiting for heals it.
  await svc.storeElement({
    element: { id: target.id, name: "Renamed", elementType: "Function" as never, systemId: sys.id },
    record: { description: "reworded", result: "Done" },
  });
  const [healed] = await svc.retrieveElements([comp.id]);
  assert.ok(healed.relationships.some((r) => r.verb === "performs" && r.to_element_id === target.id), "a rename still heals");
});
