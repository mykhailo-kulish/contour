// Filter Model Tree (Requirement: Filtering The Tree Stays Local And Reversible). Pure row logic —
// needs no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRows, matchParts, normalize, rowKeys } from "../src/ui/treeFilter.js";

type Row = Record<string, unknown>;
const ind = (n: number) => 4 + n * 14;
// A System with two Actors and a Data Objects group, built fully open, as App builds it while filtering.
const rows = (): Row[] => [
  { level: "system", id: "s1", label: "Shop", indent: ind(0), expandable: true, expanded: true, selectOpens: true, toggleKey: "sys:s1" },
  { isTabs: true, indent: ind(1), toggleKey: "sys:s1:tabs" },
  { level: "actor", id: "a1", label: "Customer", indent: ind(1), expandable: true, expanded: true, selectOpens: true, toggleKey: "actor:a1" },
  { level: "leaf", id: "f1", label: "Place Order", indent: ind(2) },
  { level: "leaf", id: "f2", label: "Cancel Order", indent: ind(2) },
  { isAdd: true, label: "Function", indent: ind(2) + 28 },
  { level: "actor", id: "a2", label: "Support Staff", indent: ind(1), expandable: true, expanded: true, selectOpens: true, toggleKey: "actor:a2" },
  { level: "leaf", id: "f3", label: "Refund Payment", indent: ind(2) },
  { isAdd: true, label: "Actor", indent: ind(1) + 28 },
  { level: "group", label: "Data Objects", indent: ind(1), count: "2", expandable: true, expanded: true, labelToggles: true, toggleKey: "grp:s1:DataObject" },
  { level: "leaf", id: "d1", label: "Order", indent: ind(2) },
  { level: "leaf", id: "d2", label: "Payment", indent: ind(2) },
  { isAdd: true, label: "Data Object", indent: ind(2) + 28 },
  { level: "system", id: "s2", label: "Billing", indent: ind(0), expandable: true, expanded: false, toggleKey: "sys:s2" },
];
const labels = (r: Row[]) => r.map((x) => String(x.label ?? (x.isTabs ? "<tabs>" : "?")));

test("no text leaves the rows untouched", () => {
  const input = rows();
  for (const q of ["", "   "]) {
    const out = filterRows(input, q);
    assert.equal(out.active, false);
    assert.equal(out.rows, input);
  }
});

test("matches ignore case and keep the path to each match, and nothing else", () => {
  const out = filterRows(rows(), "ORDER");
  assert.equal(out.active, true);
  assert.deepEqual(labels(out.rows), ["Shop", "<tabs>", "Customer", "Place Order", "Cancel Order", "Data Objects", "Order"]);
  assert.equal(out.matches, 3);
  assert.equal(out.rows.find((r) => r.label === "Data Objects")!.count, "1");
});

test("a match in another System keeps only that System's own path; no match hides the tree", () => {
  assert.deepEqual(labels(filterRows(rows(), "bill").rows), ["Billing"]);
  const none = filterRows(rows(), "zzz");
  assert.deepEqual(none.rows, []);
  assert.equal(none.matches, 0);
  assert.equal(none.active, true);
});

test("a group node and the grouping tabs are never matches on their own", () => {
  assert.deepEqual(filterRows(rows(), "data").rows, []);
  assert.deepEqual(filterRows(rows(), "tabs").rows, []);
});

test("kept rows cannot toggle or open anything, are highlighted, and add rows are dropped", () => {
  const out = filterRows(rows(), "customer");
  assert.deepEqual(labels(out.rows), ["Shop", "<tabs>", "Customer"]);
  for (const r of out.rows.filter((x) => !x.isTabs)) {
    assert.equal(r.expandable, false);
    assert.equal(r.selectOpens, false);
    assert.equal(r.labelToggles, false);
    assert.equal(r.hl, "customer");
  }
  assert.ok(!out.rows.some((r) => r.isAdd));
});

test("filtering does not modify the rows it was given (clearing returns the tree as it was)", () => {
  const input = rows();
  const before = JSON.stringify(input);
  filterRows(input, "order");
  assert.equal(JSON.stringify(input), before);
});

test("matchParts picks out every occurrence, whatever the case", () => {
  assert.deepEqual(matchParts("Order Orders", "ord"), [
    { text: "Ord", hit: true }, { text: "er ", hit: false }, { text: "Ord", hit: true }, { text: "ers", hit: false }]);
  assert.deepEqual(matchParts("Shop", ""), [{ text: "Shop", hit: false }]);
  assert.deepEqual(matchParts("Shop", "zz"), [{ text: "Shop", hit: false }]);
  assert.equal(normalize("  MiXed "), "mixed");
});

test("row keys stay unique when one element is drawn twice (clearing the filter left stale rows)", () => {
  const shared = [
    { level: "system", id: "s1", label: "Sports", indent: ind(0) },
    { level: "leaf", id: "req:r1", label: "License-Filtered Offer", indent: ind(2) },
    { level: "system", id: "s2", label: "Trading", indent: ind(0) },
    { level: "leaf", id: "req:r1", label: "License-Filtered Offer", indent: ind(2) },
    { isAdd: true, label: "Requirement", indent: ind(2) + 28 },
    { isAdd: true, label: "Requirement", indent: ind(2) + 28 },
  ];
  const keys = rowKeys(shared);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(keys.slice(0, 4), ["s1", "req:r1", "s2", "req:r1#1"]);
  assert.deepEqual(rowKeys(shared), keys, "stable across renders");
});
