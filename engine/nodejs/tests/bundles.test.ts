// Contour v0.7: homes, Bundles, effective sets, check 11 and the new gaps, Bundles in Change Sets,
// and the one-time migration that homes legacy definitions and packs them into Bundles
// (contour.md 3.6, 3.7).
//
// Needs a disposable PostgreSQL — never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type Bun = typeof import("../src/core/bundles.js");
type Chk = typeof import("../src/core/checkModel.js");
type Errors = typeof import("../src/core/errors.js");
let svc: Svc, cs: Cs, bun: Bun, chk: Chk, errors: Errors;

before(async () => {
  if (!url) return;
  process.env.CONTOUR_DATABASE_URL = url;
  delete process.env.CONTOUR_DB_IAM_AUTH;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  bun = await import("../src/core/bundles.js");
  chk = await import("../src/core/checkModel.js");
  errors = await import("../src/core/errors.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
const u = () => randomUUID().slice(0, 8);
const newSystem = () => svc.storeElement({ element: { name: `B ${u()}`, elementType: T("System") }, record: { description: "s" } });
const el = (sys: { id: string }, type: string, name: string, record: Record<string, unknown> = {}) =>
  svc.storeElement({ element: { name, elementType: T(type), systemId: sys.id }, record: { description: name, ...record } });
const req = (sys: { id: string }, name: string, opts: object = {}) => svc.storeRequirement(randomUUID(), name, `${name} text`, { home: { systemId: sys.id }, ...opts });
const grd = (sys: { id: string }, name: string, opts: object = {}) => svc.storeGuardrail(randomUUID(), name, `${name} text`, { home: { systemId: sys.id }, ...opts });
const effective = async (id: string) => (await cs.resolveEffectiveSet(id));
const prov = (set: { requirements: { name: string; provenance: string[] }[]; guardrails: { name: string; provenance: string[] }[] }, n: string) =>
  [...set.requirements, ...set.guardrails].find((x) => x.name === n)?.provenance;

test("a definition's name is unique within its home, not across the model", { skip }, async () => {
  const a = await newSystem(), b = await newSystem();
  const name = `Same Name ${u()}`;
  await req(a, name);
  await req(b, name); // another home: fine
  await assert.rejects(req(a, name), (e: unknown) => e instanceof errors.NameTaken);
  assert.equal((await svc.resolveRequirements([name], a.id)).length, 1);
  await assert.rejects(svc.storeRequirement(randomUUID(), "No Home", "x"), (e: unknown) => e instanceof errors.InvalidDefinition);
});

test("a Requirement binds only the element that references it; a Guardrail binds what it contains", { skip }, async () => {
  const sys = await newSystem();
  const r = `Min ${u()}`, g = `Boundary ${u()}`;
  await req(sys, r); await grd(sys, g);
  const fn = await el(sys, "Function", `Place ${u()}`, { result: "Done" });
  const fn2 = await el(sys, "Function", `Other ${u()}`, { result: "Done" });
  const comp = await el(sys, "Component", `svc-${u()}`, { rationale: "r", performs: [fn.name], guardrails: [g], requirements: [r] });
  const a = await effective(comp.id), f = await effective(fn.id);
  assert.deepEqual(prov(a, r), ["direct"]);
  assert.equal(prov(f, r), undefined, "a Requirement does not flow down");
  assert.deepEqual(prov(f, g), [`inherited from ${comp.name}`]);
  assert.equal(prov(await effective(fn2.id), g), undefined, "an element the Component does not contain is not bound");
});

test("a System Guardrail binds every element; an Actor's rules bind the Interfaces serving it", { skip }, async () => {
  const sys = await newSystem();
  const g = `System Rule ${u()}`, ar = `Channel ${u()}`, ag = `Access ${u()}`;
  await grd(sys, g); await req(sys, ar); await grd(sys, ag);
  const sysRec = await svc.retrieveElement(sys.id);
  await svc.storeElement({ element: { id: sys.id, name: sys.name, elementType: T("System") }, record: { ...sysRec.record!.body, guardrails: [g] } });
  const fn = await el(sys, "Function", `F ${u()}`, { result: "Done" });
  const actor = await el(sys, "Actor", `Customer ${u()}`, { requirements: [ar], guardrails: [ag], uses: [fn.name] });
  await el(sys, "Component", `c-${u()}`, { rationale: "r", performs: [fn.name] });
  const iface = await el(sys, "Interface", `API ${u()}`, { serves: actor.name, exposes: [fn.name], rationale: "r" });
  const i = await effective(iface.id);
  assert.deepEqual(prov(i, ar), [`from Actor ${actor.name}`]);
  assert.deepEqual(prov(i, ag), [`from Actor ${actor.name}`]);
  assert.deepEqual(prov(i, g), [`inherited from ${sys.name}`]);
  assert.equal(prov(await effective(fn.id), ag), undefined, "the Actor's rules stop at the Interface");
  assert.deepEqual(prov(await effective(fn.id), g), [`inherited from ${sys.name}`]);
});

test("Bundles apply whole, include other Bundles, and a rule reached twice is one entry with both paths", { skip }, async () => {
  const sys = await newSystem();
  const core = `Clean Core ${u()}`, ddd = `DDD ${u()}`, hex = `Hex ${u()}`;
  const rule = `Dependencies Point Inward ${u()}`, own = `Aggregates ${u()}`;
  // A global Bundle with a member of its own; a System Bundle that includes it.
  const glob = await bun.storeBundle({ name: core, category: "Responsibility" });
  await svc.storeGuardrail(randomUUID(), rule, "Core depends on nothing technical.", { home: { bundleId: glob.id } });
  await grd(sys, own);
  await bun.storeBundle({ name: ddd, systemId: sys.id, guardrails: [own], bundles: [core] });
  await bun.storeBundle({ name: hex, systemId: sys.id, bundles: [core] });
  const fn = await el(sys, "Function", `F ${u()}`, { result: "Done", bundles: [ddd, hex] });
  const set = await effective(fn.id);
  assert.deepEqual(prov(set, own), [`via ${ddd}`]);
  const shown = `${core} › ${rule}`;
  assert.deepEqual(prov(set, shown)?.sort(), [`via ${ddd} → ${core}`, `via ${hex} → ${core}`].sort(), "one entry, both paths, named by the Bundle it lives in");
  assert.equal(set.guardrails.filter((x) => x.name === shown).length, 1);
});

test("check 11: names resolve within reach; a global member is reached only through its Bundle", { skip }, async () => {
  const sys = await newSystem(), other = await newSystem();
  const glob = await bun.storeBundle({ name: `Lib ${u()}` });
  const member = `Member ${u()}`;
  await svc.storeRequirement(randomUUID(), member, "x", { home: { bundleId: glob.id } });
  const foreign = `Foreign ${u()}`;
  await req(other, foreign);
  // Refused at write time: another System's definition, a global member by its own name, an unknown Bundle.
  for (const record of [{ requirements: [foreign] }, { requirements: [member] }, { bundles: [`Nope ${u()}`] }]) {
    await assert.rejects(el(sys, "Function", `Bad ${u()}`, { result: "Done", ...record }), (e: unknown) => e instanceof errors.ElementRejected);
  }
  await el(sys, "Function", `Good ${u()}`, { result: "Done", bundles: [glob.name] });
  assert.deepEqual((await chk.checkModel(sys.id)).contradictions, []);
});

test("Bundle writes: unique names, home fixed, no cycles, global includes only global", { skip }, async () => {
  const sys = await newSystem();
  const a = await bun.storeBundle({ name: `A ${u()}`, systemId: sys.id });
  const b = await bun.storeBundle({ name: `B ${u()}`, systemId: sys.id, bundles: [a.name] });
  await assert.rejects(bun.storeBundle({ id: a.id, name: a.name, bundles: [b.name] }), (e: unknown) => e instanceof errors.InvalidDefinition, "a cycle");
  await assert.rejects(bun.storeBundle({ id: a.id, name: a.name, bundles: [a.name] }), (e: unknown) => e instanceof errors.InvalidDefinition, "itself");
  await assert.rejects(bun.storeBundle({ name: a.name }), (e: unknown) => e instanceof errors.NameTaken, "across global and every System");
  await assert.rejects(bun.storeBundle({ name: `G ${u()}`, bundles: [a.name] }), (e: unknown) => e instanceof errors.InvalidDefinition, "global includes a System Bundle");
  await assert.rejects(bun.storeBundle({ id: a.id, name: a.name, systemId: (await newSystem()).id }), (e: unknown) => e instanceof errors.InvalidDefinition, "home cannot change");
  await assert.rejects(bun.storeBundle({ name: `Z ${u()}`, systemId: sys.id, requirements: ["Not Mine"] }), (e: unknown) => e instanceof errors.InvalidDefinition);
  // Referenced and included Bundles are not deletable.
  await assert.rejects(bun.deleteBundle(a.name), (e: unknown) => e instanceof errors.StillReferenced);
  assert.equal(await bun.deleteBundle(b.name), true);
  assert.equal(await bun.deleteBundle(a.name), true);
  const history = await svc.listDefinitionVersions("Bundle", a.name);
  assert.deepEqual(history.map((v) => v.deleted), [true, false]);
});

test("gaps: a deprecated definition in effect, and a reference the effective set already holds", { skip }, async () => {
  const sys = await newSystem();
  const old = `Old Rule ${u()}`, g = `Inherited ${u()}`, bothWays = `Both ${u()}`;
  await req(sys, old, { status: "deprecated" });
  await grd(sys, g); await grd(sys, bothWays);
  await bun.storeBundle({ name: `Pack ${u()}`, systemId: sys.id, guardrails: [bothWays] });
  const pack = (await bun.searchBundles("Pack", sys.id)).find((b) => b.system_id === sys.id)!;
  const fn = await el(sys, "Function", `F ${u()}`, { result: "Done", requirements: [old], guardrails: [g, bothWays], bundles: [pack.name] });
  await el(sys, "Component", `c-${u()}`, { rationale: "r", performs: [fn.name], guardrails: [g] });
  const rules = (await chk.checkModel(sys.id)).gaps.map((x) => `${x.rule}: ${x.finding}`);
  assert.ok(rules.some((r) => r.startsWith("deprecated definition in effect") && r.includes(old)));
  assert.ok(rules.some((r) => r.startsWith("redundant reference") && r.includes(g)), "listed and inherited");
  assert.ok(rules.some((r) => r.startsWith("redundant reference") && r.includes(bothWays)), "listed and via a Bundle");
});

test("Bundles travel in Change Sets; a global Bundle never does; preview reports the effective-set delta", { skip }, async () => {
  const sys = await newSystem();
  const g = `Boundary ${u()}`;
  await grd(sys, g);
  const fn = await el(sys, "Function", `F ${u()}`, { result: "Done" });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "pack" });
  const bundleName = `Pack ${u()}`;
  const staged = await cs.stageChange({ changeSetId: set.id, targetKind: "Bundle", operation: "store", payload: { name: bundleName, description: "d", guardrails: [g] } });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", id: fn.id,
    payload: { name: fn.name, elementType: "Function", record: { description: "f", result: "Done", bundles: [bundleName] } } });
  const glob = await bun.storeBundle({ name: `Shared ${u()}` });
  await assert.rejects(cs.stageChange({ changeSetId: set.id, targetKind: "Bundle", operation: "store", id: glob.id, payload: { name: glob.name } }),
    (e: unknown) => e instanceof errors.OutsideChangeSetSystem);

  const preview = await cs.previewChangeSet(set.id);
  assert.equal(preview.wouldCommit, true);
  const d = preview.effectiveSetDelta.find((x) => x.id === fn.id);
  assert.deepEqual(d?.gained.map((x) => [x.name, x.provenance]), [[g, [`via ${bundleName}`]]]);
  assert.ok(preview.changes.find((c) => c.targetKind === "Bundle")?.changes.some((c) => c.field === "guardrails" && c.name === g));
  assert.equal((await svc.retrieveElement(fn.id)).record?.body.bundles, undefined, "nothing applied by a preview");

  await cs.commitChangeSet(set.id);
  assert.equal((await bun.retrieveBundle(bundleName)).id, staged.targetId);
  assert.deepEqual(prov(await effective(fn.id), g), [`via ${bundleName}`]);
  const diff = await cs.diffChangeSet(set.id);
  assert.ok(diff.changes.some((c) => c.targetKind === "Bundle" && c.name === bundleName));
});

test("a global Bundle's change names every element in every System that applies it", { skip }, async () => {
  const a = await newSystem(), b = await newSystem();
  const glob = await bun.storeBundle({ name: `Reg ${u()}` });
  const rule = `Erasable ${u()}`;
  await svc.storeRequirement(randomUUID(), rule, "v1", { home: { bundleId: glob.id }, changeNote: "v1" });
  const fa = await el(a, "Function", `FA ${u()}`, { result: "Done", bundles: [glob.name] });
  const fb = await el(b, "Function", `FB ${u()}`, { result: "Done", bundles: [glob.name] });
  const member = await svc.retrieveRequirement(rule, { bundleId: glob.id });
  await svc.storeRequirement(member.id, rule, "v2", { home: { bundleId: glob.id }, changeNote: "v2" });
  const d = await svc.diffDefinition("Requirement", rule, 1, 2, { bundleId: glob.id });
  assert.deepEqual(new Set(d.impact.map((i) => i.id)), new Set([fa.id, fb.id]));
  assert.deepEqual(new Set(d.impact.map((i) => i.systemName)), new Set([a.name, b.name]));
  // Deleting the Bundle takes its members and is refused while elements apply it.
  await assert.rejects(bun.deleteBundle(glob.name), (e: unknown) => e instanceof errors.StillReferenced);
});

test("migration homes legacy definitions and packs Bundles without changing any effective set", { skip }, async () => {
  const { migrateToV07, UNASSIGNED_BUNDLE } = await import("../src/core/migrateV07.js");
  const c = await svc.pool.connect();
  try {
    // Everything below runs in one transaction that is rolled back: legacy rows (no home) cannot exist
    // once the migration has run, so the constraint is lifted only inside it.
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock($1)", [0x436f6e74]); // the engine-wide write lock: no writer is mid-flight while the table is altered
    for (const t of ["contour_requirement", "contour_guardrail"]) await c.query(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_has_home`);
    const insertEl = async (type: string, name: string, systemId: string | null, body: object = {}) => {
      const id = randomUUID();
      await c.query("INSERT INTO contour_element (id, name, system_id, element_type) VALUES ($1, $2, $3, $4)", [id, name, systemId, type]);
      await c.query("INSERT INTO contour_record (id, element_id, body) VALUES ($1, $2, $3::jsonb)", [randomUUID(), id, JSON.stringify(body)]);
      return id;
    };
    const legacy = async (table: string, name: string) => { await c.query(`INSERT INTO ${table} (id, name, description) VALUES ($1, $2, 'legacy')`, [randomUUID(), name]); return name; };
    const p1 = await legacy("contour_requirement", `P1 ${u()}`), p2 = await legacy("contour_guardrail", `P2 ${u()}`);
    const solo = await legacy("contour_requirement", `Solo ${u()}`);
    const shared = await legacy("contour_guardrail", `Shared ${u()}`);
    const orphan = await legacy("contour_requirement", `Orphan ${u()}`);
    const a = await insertEl("System", `MA ${u()}`, null), b = await insertEl("System", `MB ${u()}`, null);
    const f1 = await insertEl("Function", `M1 ${u()}`, a, { requirements: [p1, solo], guardrails: [p2, shared] });
    const f2 = await insertEl("Function", `M2 ${u()}`, a, { requirements: [p1], guardrails: [p2] });
    const f3 = await insertEl("Function", `M3 ${u()}`, b, { guardrails: [shared] });

    const report = await migrateToV07(c);
    assert.ok(report.systemBundles >= 1 && report.sharedBundles >= 1 && report.unassigned >= 1);
    const row = async (t: string, n: string) => (await c.query<{ system_id: string | null; bundle_id: string | null }>(`SELECT system_id, bundle_id FROM ${t} WHERE name = $1`, [n])).rows[0];
    assert.equal((await row("contour_requirement", solo)).system_id, a);
    assert.equal((await row("contour_requirement", p1)).system_id, a);
    assert.ok((await row("contour_guardrail", shared)).bundle_id, "shared by two Systems: a member of a global Bundle");
    const parked = await c.query("SELECT b.name FROM contour_requirement r JOIN contour_bundle b ON b.id = r.bundle_id WHERE r.name = $1", [orphan]);
    assert.equal(parked.rows[0].name, UNASSIGNED_BUNDLE);

    const rec = async (id: string) => (await c.query<{ body: Record<string, unknown> }>("SELECT body FROM contour_record WHERE element_id = $1", [id])).rows[0].body;
    const r1 = await rec(f1), r2 = await rec(f2), r3 = await rec(f3);
    assert.deepEqual(r1.requirements, [solo], "P1 left the direct list; Solo stays (only one element has it)");
    assert.equal((r1.bundles as string[]).length, 2, "the packed Bundle and the shared one");
    assert.equal(r2.requirements, undefined);
    assert.equal(r2.guardrails, undefined);
    assert.equal((r2.bundles as string[]).length, 1, "the packed Bundle");
    assert.equal(r3.guardrails, undefined);
    assert.deepEqual(r3.bundles, [shared], "the shared definition is now a Bundle of one named after it");
    const packed = await c.query("SELECT count(*)::int AS n FROM contour_bundle_member m JOIN contour_bundle b ON b.id = m.bundle_id WHERE b.system_id = $1", [a]);
    assert.equal(packed.rows[0].n, 2);
    const last = await c.query("SELECT change_note FROM contour_element_version WHERE element_id = $1 ORDER BY version DESC LIMIT 1", [f1]);
    assert.match(last.rows[0].change_note, /v0\.7 migration/);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    c.release();
  }
});
