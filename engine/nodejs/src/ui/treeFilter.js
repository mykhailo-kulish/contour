// Filter Model Tree (Requirement: Filtering The Tree Stays Local And Reversible).
//
// Pure functions over the tree's flat rows, so filtering touches nothing but what is drawn: no
// engine call, no change to the selection, and no change to the expand state the Modeler set (the
// caller builds the rows fully open while a filter is on and never writes `open`).
//
// A row is { id?, label, level?, indent, count?, expandable?, expanded?, toggleKey?, isAdd?,
// isTabs?, isNote?, … } in tree order; a row's descendants are the rows after it with a greater
// indent, up to the next row at its own indent or less.

export const normalize = (s) => String(s ?? "").trim().toLowerCase();

// Rows that carry an element's own name, and so can match. A group node ("Data Objects") is only
// a way of organising what is under it.
const MATCHABLE = new Set(["system", "actor", "component", "leaf"]);

// The pieces of `label` split at every case-insensitive occurrence of `query`, for picking out the
// text that matched: [{ text, hit }].
export function matchParts(label, query) {
  const text = String(label ?? "");
  const q = normalize(query);
  if (!q) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const out = [];
  let at = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, at)) {
    if (i > at) out.push({ text: text.slice(at, i), hit: false });
    out.push({ text: text.slice(i, i + q.length), hit: true });
    at = i + q.length;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out.length ? out : [{ text, hit: false }];
}

// Narrow `rows` to the rows whose name contains `query` and the branches leading to them. Returns
// { rows, matches, active }: with no query the rows come back untouched. Kept rows lose their
// chevron and open-on-select (nothing a click does while filtering may change what is expanded),
// get `hl` (the query, for highlighting) and, for a group node, `count` = how many of its members
// match. "+ Add" rows are dropped, as are notes; a System's grouping tabs stay with a kept System.
export function filterRows(rows, query) {
  const q = normalize(query);
  if (!q) return { rows, matches: 0, active: false };

  const items = rows.filter((r) => !r.isAdd && !r.isNote);
  const self = items.map((r) => !r.isTabs && MATCHABLE.has(r.level) && String(r.label ?? "").toLowerCase().includes(q));
  const windowEnd = (i) => {
    let j = i + 1;
    while (j < items.length && items[j].indent > items[i].indent) j += 1;
    return j;
  };

  const out = [];
  let matches = 0;
  let systemKept = false;
  items.forEach((r, i) => {
    const end = windowEnd(i);
    let below = 0;
    for (let j = i + 1; j < end; j += 1) if (self[j]) below += 1;

    if (r.level === "system") systemKept = self[i] || below > 0;
    const keep = r.isTabs ? systemKept : self[i] || below > 0;
    if (!keep) return;
    if (r.isTabs) { out.push(r); return; }

    if (self[i]) matches += 1;
    const shown = { ...r, expandable: false, expanded: false, selectOpens: false, labelToggles: false, hl: q };
    if (r.level === "group") shown.count = String(below);
    out.push(shown);
  });
  return { rows: out, matches, active: true };
}

// A React key per row, unique within the list. One element can be drawn more than once — a
// Requirement shared by two Systems, a Function two Actors use — so a repeat of the same base key
// gets an occurrence suffix. Duplicate keys make React leave stale rows behind when the list changes
// (e.g. when a filter is cleared).
export function rowKeys(rows) {
  const seen = new Map();
  return rows.map((row, i) => {
    const base = String(row.id || row.toggleKey || `i${i}`);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return n ? `${base}#${n}` : base;
  });
}
