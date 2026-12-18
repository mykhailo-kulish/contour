// The definition editor's pickers and read-only panels (Requirement: Bundle Pickers Offer Only What
// Is In Reach; Meanings UI binding: Resolved contents, APPLIES TO). Pure logic — needs no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appliesTo, attachOptions, heldBy, includeOptions, ownOf, reachOf, resolvedContents } from "../src/ui/definitions.js";

const S = "sys-1", OTHER = "sys-2";
const def = (name: string, extra: Record<string, unknown> = {}) => ({ id: name, name, systemId: S, status: "active", ...extra });
const bundle = (name: string, extra: Record<string, unknown> = {}) =>
  ({ id: name, name, systemId: S, status: "active", requirements: [], guardrails: [], bundles: [], ...extra });

test("pickers never offer a deprecated definition, nor one already attached", () => {
  const defs = [def("Audit Trail"), def("Old Rule", { status: "deprecated" }), def("Encrypt At Rest")];
  assert.deepEqual(attachOptions(defs), ["Audit Trail", "Encrypt At Rest"]);
  assert.deepEqual(attachOptions(defs, ["Audit Trail"]), ["Encrypt At Rest"]);
});

test("members are picked from the System's own definitions only, never a global Bundle's members", () => {
  const defs = [def("Mine"), def("Theirs", { systemId: OTHER }), def("Library Member", { systemId: null, bundleId: "g1" })];
  assert.deepEqual(ownOf(defs, S).map((d) => d.name), ["Mine"]);
});

test("a System reaches its own Bundles and the global ones", () => {
  const all = [bundle("Own"), bundle("Global", { systemId: null }), bundle("Elsewhere", { systemId: OTHER })];
  assert.deepEqual(reachOf(all, S).map((b) => b.name), ["Own", "Global"]);
});

test("includes offer neither the Bundle itself nor one that already includes it", () => {
  const a = bundle("A", { bundles: ["B"] });
  const b = bundle("B", { bundles: ["C"] });
  const c = bundle("C");
  const d = bundle("D");
  const old = bundle("Old", { status: "deprecated" });
  const g = bundle("Global Base", { systemId: null });
  const elsewhere = bundle("Elsewhere", { systemId: OTHER });
  const all = [a, b, c, d, old, g, elsewhere];
  // C is included by B, which A includes: offering A or B to C would close a cycle.
  assert.deepEqual(includeOptions(c, all), ["D", "Global Base"]);
  // A already includes B; it may still take C (reached twice is fine) and D, never itself.
  assert.deepEqual(includeOptions(a, all), ["C", "D", "Global Base"]);
});

test("a global Bundle includes only global Bundles", () => {
  const g = bundle("Global Base", { systemId: null });
  const g2 = bundle("Global Extra", { systemId: null });
  assert.deepEqual(includeOptions(g, [g, g2, bundle("Own")]), ["Global Extra"]);
});

test("resolved contents flatten includes, listing each rule once with every path", () => {
  const core = bundle("Clean Core", { guardrails: ["No Framework In Core"] });
  const ddd = bundle("Domain-Driven Design", { requirements: ["Ubiquitous Language"], bundles: ["Clean Core"] });
  const hex = bundle("Hexagonal", { guardrails: ["No Framework In Core"], bundles: ["Clean Core"] });
  const top = bundle("Architecture", { bundles: ["Domain-Driven Design", "Hexagonal"] });
  const got = resolvedContents(top, [core, ddd, hex, top]);
  assert.deepEqual(got, [
    { kind: "Guardrail", name: "No Framework In Core", paths: ["via Domain-Driven Design", "via Hexagonal"] },
    { kind: "Requirement", name: "Ubiquitous Language", paths: ["via Domain-Driven Design"] },
  ]);
  assert.deepEqual(resolvedContents(hex, [core, ddd, hex, top]).map((e) => e.paths), [["direct", "via Clean Core"]]);
});

test("resolved contents survive a cycle in stored data without looping", () => {
  const a = bundle("A", { requirements: ["R"], bundles: ["B"] });
  const b = bundle("B", { requirements: ["S"], bundles: ["A"] });
  assert.deepEqual(resolvedContents(a, [a, b]).map((e) => e.name), ["R", "S"]);
});

test("Part of lists the Bundles that hold a definition or include a Bundle", () => {
  const all = [bundle("X", { requirements: ["R"] }), bundle("Y", { requirements: ["R"], bundles: ["X"] }), bundle("Z")];
  assert.deepEqual(heldBy("Requirement", "R", all), ["X", "Y"]);
  assert.deepEqual(heldBy("Bundle", "X", all), ["Y"]);
  assert.deepEqual(heldBy("Guardrail", "R", all), []);
});

test("APPLIES TO lists direct references and elements reached through a Bundle, marked via it", () => {
  const inner = bundle("Inner", { requirements: ["R"] });
  const outer = bundle("Outer", { bundles: ["Inner"] });
  const els = [
    { id: "f1", name: "Place Order", requirements: ["R"], bundles: [] },
    { id: "f2", name: "Cancel Order", requirements: [], bundles: ["Outer"] },
    { id: "f3", name: "Refund", requirements: [], bundles: [] },
  ];
  assert.deepEqual(appliesTo("Requirement", "R", els, [inner, outer]), {
    elements: [{ id: "f2", name: "Cancel Order", via: "Outer" }, { id: "f1", name: "Place Order", via: null }],
    bundles: ["Inner"],
  });
  assert.deepEqual(appliesTo("Bundle", "Inner", els, [inner, outer]), {
    elements: [{ id: "f2", name: "Cancel Order", via: "Outer" }],
    bundles: ["Outer"],
  });
});
