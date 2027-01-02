// The Meanings frontend client. Calls only the BFF (/bff) — never contour-engine
// directly. The BFF holds the service identity and reaches the Contour Service
// API; the browser reaches only Meanings' own channel.
const BASE = import.meta.env.VITE_BFF_BASE || "/bff";

export class CatalogUnavailable extends Error {}
export class Rejected extends Error {
  constructor(violations) {
    super("Rejected");
    this.violations = violations;
  }
}
export class NotFound extends Error {}
// Commit Change Set's Baseline Moved: a target changed on the baseline since it was staged.
export class BaselineMoved extends Error {
  constructor(moved) {
    super("Baseline Moved");
    this.moved = moved || [];
  }
}
// The active Change Set was committed or reverted meanwhile.
export class ChangeSetClosed extends Error {}
// Delete Definition's Still Referenced: an element still names it, or a Bundle holds or includes it.
export class StillReferenced extends Error {}

// Console Writes Name Their Modeler: the self-declared name, remembered in this browser and sent
// with every request. Until proper authentication it labels a change; it does not prove who made it.
const NAME_KEY = "contour.modeler";
export function modelerName() {
  try { return localStorage.getItem(NAME_KEY) || ""; } catch { return ""; }
}
export function setModelerName(name) {
  try { localStorage.setItem(NAME_KEY, String(name || "").trim()); } catch { /* private mode */ }
}
// Save Element's Version Conflict: someone else saved the element after it was opened.
export class VersionConflict extends Error {
  constructor(currentVersion) {
    super("Version Conflict");
    this.currentVersion = currentVersion;
  }
}

// A POST answered one JSON object a line: each is handed on as it arrives, and the `result` line is
// what is returned. An answer that ends without one did not arrive.
async function stream(path, body, onEvent, signal) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", ...(modelerName() ? { "x-contour-modeler": encodeURIComponent(modelerName()) } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw new CatalogUnavailable();
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = "", result = null;
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? "\n" : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      const e = JSON.parse(l);
      if (e.type === "result") result = e.result;
      else if (e.type === "error") throw new CatalogUnavailable();
      else onEvent(e);
    }
    if (done) break;
  }
  if (!result) throw new CatalogUnavailable();
  return result;
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(modelerName() ? { "x-contour-modeler": encodeURIComponent(modelerName()) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new CatalogUnavailable();
  }
  if (res.status === 503) throw new CatalogUnavailable();
  if (res.status === 404) throw new NotFound();
  if (res.status === 409) {
    const data = await res.json().catch(() => ({}));
    if (data.outcome === "Baseline Moved") throw new BaselineMoved(data.moved);
    if (data.outcome === "Change Set Not Open") throw new ChangeSetClosed(data.detail || "Change Set Not Open");
    if (data.outcome === "Still Referenced") throw new StillReferenced(data.detail || "Still Referenced");
    throw new VersionConflict(data.currentVersion);
  }
  if (res.status === 422) {
    const data = await res.json().catch(() => ({}));
    throw new Rejected(data.violations || ["Rejected"]);
  }
  if (!res.ok) throw new CatalogUnavailable();
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

export const api = {
  // Explore Models — list elements (Systems in the picker, or a System's scope).
  explore: (params) => {
    const q = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") q.append(k, v);
    });
    return call("GET", `/explore?${q.toString()}`);
  },
  // Open Model — the System plus a light index of every element in its scope
  // (id/name/type + the uses/requirements/guardrails reference lists the tree
  // nests by; no full records). The editor loads a full record per element.
  // Every read takes an optional Change Set `cs`: the model read through it (a draft overlaid, a
  // committed one marked) — the projection the Console is viewing.
  model: (systemId, cs) => call("GET", `/model/${encodeURIComponent(systemId)}` + (cs ? `?cs=${encodeURIComponent(cs)}` : "")),
  // Read Element — one element's full record + relationships (populates a form).
  element: (id, cs) => call("GET", `/elements/${encodeURIComponent(id)}` + (cs ? `?cs=${encodeURIComponent(cs)}` : "")),
  // Read Element — batch: the full records of a set of elements in one call, to
  // hydrate an opened element's cross-reference set for the inspector.
  elements: (ids, cs) => call("POST", `/elements/batch`, { ids, ...(cs ? { cs } : {}) }),
  // Read Element (Diagram View) — the neutral node/edge graph for one element,
  // rendered client-side with Mermaid. Unwraps the BFF's { graph } envelope.
  // With a Change Set: the graph marked with its delta (history mode).
  // view: "systems" | "components" for a System's dependency views (default: its Functions graph).
  graph: (id, cs, view) => call("GET", `/graph/${encodeURIComponent(id)}${[cs && `cs=${encodeURIComponent(cs)}`, view && view !== "functions" && `view=${view}`].filter(Boolean).map((p, i) => (i ? "&" : "?") + p).join("")}`).then((r) => (r && r.graph) || null),
  // View Element History — an element's versions (newest first), and the typed
  // delta between two of them (omitted: latest vs the one before).
  versions: (id) => call("GET", `/elements/${encodeURIComponent(id)}/versions`).then((r) => (r && r.items) || []),
  // Review Change Set — a System's Change Sets, and one of them before/after (a draft also says
  // whether it would commit and why not).
  // With elementIds: only those that touched (or, a draft, stage) any of them.
  changeSets: (systemId, elementIds) => call("GET", `/systems/${encodeURIComponent(systemId)}/change-sets${elementIds && elementIds.length ? `?elements=${elementIds.map(encodeURIComponent).join(",")}` : ""}`).then((r) => (r && r.items) || []),
  changeSet: (id) => call("GET", `/change-sets/${encodeURIComponent(id)}`),
  diff: (id, from, to) => {
    const q = new URLSearchParams();
    if (from != null) q.append("from", from);
    if (to != null) q.append("to", to);
    return call("GET", `/elements/${encodeURIComponent(id)}/diff?${q.toString()}`);
  },
  // Search Requirements / Guardrails — the definitions available to attach.
  requirements: (query) => call("GET", `/requirements?query=${encodeURIComponent(query || "")}`),
  guardrails: (query) => call("GET", `/guardrails?query=${encodeURIComponent(query || "")}`),
  // Resolve Requirements / Guardrails — batch-resolve definitions by exact name
  // in one request each (Definitions Resolve In One Query), for building the tree.
  // Names are unique only within a System (Contour v0.7), so they resolve within one.
  resolveRequirements: (names, cs, systemId) => call("POST", `/requirements/resolve`, { names, systemId, ...(cs ? { cs } : {}) }),
  resolveGuardrails: (names, cs, systemId) => call("POST", `/guardrails/resolve`, { names, systemId, ...(cs ? { cs } : {}) }),
  // Bundles a System reaches (its own and the global ones), by name; and what binds one element.
  resolveBundles: (names, cs, systemId) => call("POST", `/bundles/resolve`, { names, systemId, ...(cs ? { cs } : {}) }),
  // Open Model — every definition a System holds and every Bundle it reaches, referenced or not.
  allRequirements: (cs, systemId) => call("POST", `/requirements/resolve`, { all: true, systemId, ...(cs ? { cs } : {}) }),
  allGuardrails: (cs, systemId) => call("POST", `/guardrails/resolve`, { all: true, systemId, ...(cs ? { cs } : {}) }),
  allBundles: (cs, systemId) => call("POST", `/bundles/resolve`, { all: true, systemId, ...(cs ? { cs } : {}) }),
  effectiveSet: (id, cs) => call("GET", `/effective/${encodeURIComponent(id)}` + (cs ? `?cs=${encodeURIComponent(cs)}` : "")),
  // Save Element — Store Element (create when no id, update with id).
  place: (payload) => call("POST", `/elements`, payload),
  save: (id, payload) => call("POST", `/elements/${encodeURIComponent(id)}`, payload),
  // Check Model in View — Check Model (the authority on contradictions & gaps).
  check: (systemId, cs) => call("GET", `/check/${encodeURIComponent(systemId)}` + (cs ? `?cs=${encodeURIComponent(cs)}` : "")),
  // Define Requirement / Guardrail — Store Requirement / Store Guardrail.
  defineRequirement: (id, payload) => call("PUT", `/requirements/${encodeURIComponent(id)}`, payload),
  defineGuardrail: (id, payload) => call("PUT", `/guardrails/${encodeURIComponent(id)}`, payload),
  // Define Bundle — Store Bundle (a System Bundle), or staged into the active Change Set.
  defineBundle: (id, payload) => call("PUT", `/bundles/${encodeURIComponent(id)}`, payload),
  // Delete Definition — Delete Requirement / Guardrail / Bundle, or staged into the active Change Set.
  deleteDefinition: (kind, id, payload) => call("DELETE", `/${{ Requirement: "requirements", Guardrail: "guardrails", Bundle: "bundles" }[kind]}/${encodeURIComponent(id)}`, payload),
  // Start a new Change Set (with the edit in hand as its first change), commit or revert one, read its summary.
  startChangeSet: (payload) => call("POST", `/change-sets`, payload),
  commitChangeSet: (id) => call("POST", `/change-sets/${encodeURIComponent(id)}/commit`, {}),
  revertChangeSet: (id) => call("DELETE", `/change-sets/${encodeURIComponent(id)}`),
  // View System Home — one System at a glance (read-only).
  systemHome: (systemId, cs) => call("GET", `/systems/${encodeURIComponent(systemId)}/home` + (cs ? `?cs=${encodeURIComponent(cs)}` : "")),
  // Read Assistant Settings / Run Assistant Skill (Ask The Assistant): read-only; ask false only builds the prompt.
  assistantSettings: () => call("GET", `/assistant/settings`),
  assistantScope: (systemId, elementId, added, changeSetId) =>
    call("GET", `/assistant/scope?${new URLSearchParams({ systemId, ...(elementId ? { elementId } : {}), ...(added.length ? { added: added.join(",") } : {}), ...(changeSetId ? { changeSetId } : {}) })}`),
  assistantStream: (payload, onEvent, signal) => stream("/assistant/run", { ...payload, stream: true }, onEvent, signal),
  assistantRun: (payload) => call("POST", `/assistant/run`, payload),
  changeSetSummary: (id) => call("GET", `/change-sets/${encodeURIComponent(id)}/summary`),
};

export const TYPE_LABEL = {
  System: "System",
  Component: "Component",
  Interface: "Interface",
  Function: "Function",
  Event: "Event",
  DataObject: "Data Object",
  Actor: "Actor",
  Requirement: "Requirement",
  Guardrail: "Guardrail",
  Bundle: "Bundle",
};
export const typeLabel = (t) => TYPE_LABEL[t] || t;

// A Function's step verbs (contour.md §3.3). Each step is one verb pointing at
// one target element: calls→Function, uses→Function in another System,
// reads/modifies→Data Object, produces/consumes→Event.
export const STEP_VERBS = ["consumes", "calls", "uses", "reads", "modifies", "produces"];
// The verbs an alternative's effects may use (a subset — no consumes).
export const EFFECT_VERBS = ["reads", "modifies", "produces", "calls"];

// Human text for each verb, used in the step/effect dropdowns. Just the verb —
// the target dropdown beside it makes the object clear, so no repetitive gloss.
export const VERB_TEXT = {
  consumes: "consumes",
  calls: "calls",
  uses: "uses",
  reads: "reads",
  modifies: "modifies",
  produces: "produces",
};
