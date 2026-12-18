// Requirement, Guardrail and Bundle helpers for the definition editor (Define Requirement or
// Guardrail, Define Bundle, Delete Definition). Pure functions over what the Console already
// loaded: they compute picker options and read-only panels, and make no engine call. The engine
// stays the authority — Store Bundle refuses an out-of-reach member or a cycle, and Resolve
// Effective Set says what binds an element.
//
// A definition here is { id, name, status, systemId, bundleId? }; a Bundle is
// { id, name, status, systemId (null = global), requirements[], guardrails[], bundles[] }.

export const isActive = (d) => !d || d.status !== "deprecated";

// Bundle Pickers Offer Only What Is In Reach: a picker never offers a deprecated definition or
// Bundle for a new attachment, nor one already attached. Names only, sorted.
export function attachOptions(defs, attached = []) {
  const taken = new Set(attached);
  return [...new Set((defs || []).filter((d) => d && isActive(d) && !taken.has(d.name)).map((d) => d.name))]
    .sort((a, b) => a.localeCompare(b));
}

// The System's own definitions of one System (a Bundle's members, an element's attachments).
export const ownOf = (defs, systemId) => (defs || []).filter((d) => d && d.systemId === systemId && !d.bundleId);

// The Bundles a System reaches: its own and the global ones.
export const reachOf = (bundles, systemId) => (bundles || []).filter((b) => b && (b.systemId === systemId || b.systemId == null));

// Every Bundle reachable from `name` through includes (not `name` itself unless a cycle returns to it).
function includedClosure(name, byName) {
  const seen = new Set();
  const walk = (n) => (byName.get(n)?.bundles || []).forEach((i) => { if (!seen.has(i)) { seen.add(i); walk(i); } });
  walk(name);
  return seen;
}

// The Bundles a Bundle may include: the ones its System reaches, never itself and never one that
// already includes it (directly or through others) — that would be a cycle. A global Bundle
// includes only global Bundles. Deprecated ones and ones already included are not offered.
export function includeOptions(bundle, bundles) {
  const reach = bundle.systemId == null ? (bundles || []).filter((b) => b.systemId == null) : reachOf(bundles, bundle.systemId);
  const byName = new Map((bundles || []).map((b) => [b.name, b]));
  const blocked = new Set([bundle.name]);
  reach.forEach((b) => { if (includedClosure(b.name, byName).has(bundle.name)) blocked.add(b.name); });
  return attachOptions(reach.filter((b) => !blocked.has(b.name)), bundle.bundles || []);
}

// Resolved contents: every Requirement and Guardrail a Bundle applies, flattened through its
// includes, each with every path it arrives by ("direct" or "via <Bundle>"); a rule reached by
// several paths is one entry. Unknown included Bundles contribute nothing (Check Model reports them).
export function resolvedContents(bundle, bundles) {
  const byName = new Map((bundles || []).map((b) => [b.name, b]));
  const out = new Map(); // "kind:name" -> { kind, name, paths: [] }
  const add = (kind, name, path) => {
    const k = `${kind}:${name}`;
    const e = out.get(k) || { kind, name, paths: [] };
    if (!e.paths.includes(path)) e.paths.push(path);
    out.set(k, e);
  };
  const visit = (b, via, seen) => {
    const path = via ? `via ${via}` : "direct";
    (b.requirements || []).forEach((n) => add("Requirement", n, path));
    (b.guardrails || []).forEach((n) => add("Guardrail", n, path));
    (b.bundles || []).forEach((i) => {
      if (seen.has(i)) return;
      const inc = byName.get(i);
      if (inc) visit(inc, via || i, new Set([...seen, i]));
    });
  };
  visit(bundle, null, new Set([bundle.name]));
  return [...out.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind.localeCompare(b.kind)));
}

// The Bundles that hold a definition (by kind and name) or include a Bundle, among those reachable.
export function heldBy(kind, name, bundles) {
  const field = kind === "Requirement" ? "requirements" : kind === "Guardrail" ? "guardrails" : "bundles";
  return (bundles || []).filter((b) => (b[field] || []).includes(name)).map((b) => b.name).sort((a, b) => a.localeCompare(b));
}

// APPLIES TO for a Requirement, Guardrail or Bundle: every element that names it, every element
// that reaches it through a Bundle (marked "via <Bundle>"), and the Bundles that hold or include it.
// `elements` are the loaded elements of the definition's System; `bundles` the Bundles it reaches.
export function appliesTo(kind, name, elements, bundles) {
  const field = kind === "Requirement" ? "requirements" : kind === "Guardrail" ? "guardrails" : "bundles";
  const byName = new Map((bundles || []).map((b) => [b.name, b]));
  // Every Bundle whose resolved contents hold the target (for a Bundle: that include it, transitively).
  const carriers = (bundles || []).filter((b) => {
    if (b.name === name && kind === "Bundle") return false;
    if (kind === "Bundle") return includedClosure(b.name, byName).has(name);
    return resolvedContents(b, bundles).some((e) => e.kind === kind && e.name === name);
  }).map((b) => b.name);
  const carrierSet = new Set(carriers);
  const rows = [];
  (elements || []).forEach((el) => {
    if ((el[field] || []).includes(name)) rows.push({ id: el.id, name: el.name, via: null });
    const via = (el.bundles || []).filter((b) => carrierSet.has(b));
    via.forEach((b) => rows.push({ id: el.id, name: el.name, via: b }));
  });
  rows.sort((a, b) => a.name.localeCompare(b.name) || String(a.via || "").localeCompare(String(b.via || "")));
  return { elements: rows, bundles: heldBy(kind, name, bundles) };
}
