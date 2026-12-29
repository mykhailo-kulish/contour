// Ingest a Contour v0.7 YAML record into a running contour-engine via its MCP server
// (stateless streamable HTTP, JSON responses). Safe to run again: what is already stored is updated in place.
//
// A file may hold a System (with its Actors, Requirements and Guardrails), global Bundles, or both:
//   System / Actor / Requirement / Guardrail   -> store_element, store_requirement, store_guardrail (home: the System)
//   Bundle with member objects (bundles/*.yaml) -> a global Bundle: store_bundle, then each member with bundleId
//   Bundle listing member names, beside a System -> a System Bundle over that System's own definitions
// Elements are stored with their records only: the engine reads the names in a record (groups, performs,
// owns, produces, exposes, an Actor's uses, a Function's steps) and makes the relationships itself, in any order.
// A `Neighbour` block (another System seen half-open) is not stored here; model that System in its own file.
//
// Usage: node scripts/ingest.mjs ../contour-engine.yaml [http://localhost:8000/mcp]
//        node scripts/ingest.mjs ../../bundles/owasp.yaml
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const file = process.argv[2];
const MCP_URL = process.argv[3] || "http://localhost:8000/mcp";
if (!file) { console.error("Usage: node scripts/ingest.mjs <file.yaml> [mcp-url]"); process.exit(1); }

let parseYaml;
try {
  ({ parse: parseYaml } = await import("yaml"));
} catch {
  console.error("Please run `npm install` first (the `yaml` package is needed).");
  process.exit(1);
}

let rpcId = 0;
async function call(tool, args) {
  rpcId += 1;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const text = await res.text();
  // response is JSON (enableJsonResponse) or SSE; handle both
  let msg;
  if (text.startsWith("event:") || text.includes("\ndata:") || text.startsWith("data:")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    msg = JSON.parse(line.slice(5).trim());
  } else {
    msg = JSON.parse(text);
  }
  if (msg.error) throw new Error(`${tool}: ${JSON.stringify(msg.error)}`);
  const body = msg.result.content[0].text;
  try { return JSON.parse(body); } catch { throw new Error(`${tool}: ${body}`); }
}

async function initialize() {
  rpcId += 1;
  await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: rpcId, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ingest", version: "1" } },
    }),
  });
}


const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const fail = (what, name, out) => { console.error(`${what} REJECTED: ${name}`, JSON.stringify(out)); process.exit(1); };

const doc = parseYaml(readFileSync(file, "utf8")) ?? {};
await initialize();
console.log(`connected to MCP at ${MCP_URL}`);

// ---- find what is already stored, so a second run updates instead of failing ----
async function findElement(name, elementType, systemId) {
  const r = await call("search_specifications", { name, elementType, ...(systemId ? { systemId } : {}), pageSize: 50 });
  return (r.items || []).find((i) => i.name === name && i.elementType === elementType)?.id;
}
async function storeDefinition(kind, name, fields, home) {
  const lower = kind.toLowerCase();
  const args = { id: randomUUID(), name, ...fields, ...home }; // a new definition needs a client-made id
  const existing = await call(`retrieve_${lower}`, { name, ...home });
  if (existing.outcome === "Found") args.id = existing[lower].id;
  const out = await call(`store_${lower}`, args);
  if (out.outcome !== "Stored") fail(kind, name, out);
}
const defFields = (d) => ({
  description: d.description || "",
  ...(d.category ? { category: d.category } : {}),
  ...(d.status ? { status: d.status } : {}),
});

// ---- the System, bare first so its definitions have a home ----
let systemId = null;
const sys = doc.System;
if (sys) {
  const rec = {};
  for (const k of ["description", "requirements", "guardrails", "bundles", "rationale"]) if (k in sys) rec[k] = sys[k];
  rec.groups = (sys.components || []).map((c) => c.name);
  const existing = await findElement(sys.name, "System", null);
  // Stored bare: names in a record resolve as the elements they name appear, and are healed after.
  const out = await call("store_element", { ...(existing ? { id: existing } : {}), name: sys.name, elementType: "System", record: { description: rec.description || "" } });
  if (out.outcome !== "Stored") fail("System", sys.name, out);
  systemId = out.element.id;

  for (const r of asList(doc.Requirement)) await storeDefinition("Requirement", r.name, defFields(r), { systemId });
  for (const g of asList(doc.Guardrail)) await storeDefinition("Guardrail", g.name, defFields(g), { systemId });
  console.log(`stored ${asList(doc.Requirement).length} requirements and ${asList(doc.Guardrail).length} guardrails`);

  // ---- every other element, with its record ----
  const items = [];
  const push = (name, elementType, body) => { const b = { ...body }; delete b.name; items.push([name, elementType, b]); };
  for (const f of sys.functions || []) push(f.name, "Function", f);
  for (const d of sys.dataObjects || []) push(d.name, "DataObject", d);
  for (const e of sys.events || []) push(e.name, "Event", e);
  for (const a of asList(doc.Actor)) push(a.name, "Actor", a);
  for (const c of sys.components || []) push(c.name, "Component", c);
  for (const i of sys.interfaces || []) push(i.name, "Interface", i);
  for (const [name, elementType, record] of items) {
    const id = await findElement(name, elementType, systemId);
    const out = await call("store_element", { ...(id ? { id } : {}), name, elementType, systemId, record });
    if (out.outcome !== "Stored") fail(elementType, name, out);
  }
  // The System's own record last, now that what it groups exists.
  const out2 = await call("store_element", { id: systemId, name: sys.name, elementType: "System", record: rec });
  if (out2.outcome !== "Stored") fail("System", sys.name, out2);
  console.log(`stored ${items.length + 1} elements`);
  if (doc.Neighbour) console.log("skipped the Neighbour block: model that System in its own file");
}

// ---- Bundles ----
const bundles = asList(doc.Bundle);
const bundleIds = new Map();
const isGlobal = (b) => [...asList(b.requirements), ...asList(b.guardrails)].some((m) => m && typeof m === "object");
// Pass 1 stores each Bundle without its includes (an included Bundle must exist first); pass 2 adds them.
for (const b of bundles) {
  const global = isGlobal(b) || !systemId;
  const existing = await call("retrieve_bundle", { name: b.name });
  const base = { name: b.name, ...defFields(b), ...(existing.outcome === "Found" ? { id: existing.bundle.id } : global ? {} : { systemId }) };
  const names = (list) => asList(list).map((m) => (typeof m === "object" ? m.name : m));
  const out = await call("store_bundle", { ...base, ...(global ? {} : { requirements: names(b.requirements), guardrails: names(b.guardrails) }) });
  if (out.outcome !== "Stored") fail("Bundle", b.name, out);
  const bundleId = out.bundle.id;
  bundleIds.set(b.name, bundleId);
  if (global) {
    for (const m of asList(b.requirements)) if (m && typeof m === "object") await storeDefinition("Requirement", m.name, defFields(m), { bundleId });
    for (const m of asList(b.guardrails)) if (m && typeof m === "object") await storeDefinition("Guardrail", m.name, defFields(m), { bundleId });
  }
}
for (const b of bundles.filter((x) => asList(x.bundles).length)) {
  const out = await call("store_bundle", { id: bundleIds.get(b.name), name: b.name, bundles: asList(b.bundles) });
  if (out.outcome !== "Stored") fail("Bundle includes", b.name, out);
}
if (bundles.length) console.log(`stored ${bundles.length} bundle(s)`);

if (systemId) {
  const chk = await call("check_model_tool", { systemId });
  console.log(`\ncheck_model: ${chk.contradictions.length} contradictions, ${chk.gaps.length} gaps`);
  console.log(`system id: ${systemId}`);
}
