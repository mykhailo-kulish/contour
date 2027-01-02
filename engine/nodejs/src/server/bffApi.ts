// The Console (Web UI) binding transport, folded into the engine.
//
// This is NOT a modeled Interface and NOT a public REST API — it is the
// transport of the built-in Console (the Meanings UI, now the engine's own
// Console) over the one core (core/service). It calls exactly the same engine
// Functions the MCP Server calls, in-process. There is no service hop: the
// Console's Functions (Explore Models, Open Model, Read Element, Save Element,
// Check Model in View, Define Requirement or Guardrail, Define Bundle, Delete
// Definition, Start Change Set, Commit Change Set In View, Revert Change Set In
// View, View Element History, Review Change Set) are performed here, each calling
// the core Functions directly.
//
// Projection: every read takes an optional `cs` (a Change Set id) and reads
// through that Change Set (core/projection: a draft overlaid, a committed one
// marked). Writes: with `changeSetId` in the body, Save stages into that Change
// Set; without, it writes directly to the baseline.
//
// The route shapes and error contract match what the Console UI (src/ui/api.js)
// expects: 404 -> NotFound, 409 -> Version Conflict (or Still Referenced, Change
// Set Not Open, Baseline Moved, by outcome), 422 { violations } -> Rejected,
// 503 -> Catalog Unavailable.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as svc from "../core/service.js";
import * as cs from "../core/changeSets.js";
import * as proj from "../core/projection.js";
import { checkModel } from "../core/checkModel.js";
import { exportGraph, GRAPH_VIEWS, type GraphView } from "../core/render.js";
import { exportGraphWithChanges } from "../core/graphHistory.js";
import {
  BaselineMoved, ChangeSetNotOpen, ElementRejected, InvalidDefinition, NameTaken, NoSuchChangeSet, NoSuchRevision,
  NotADraft, NotFound, OutsideChangeSetSystem, StillReferenced, VersionConflict,
} from "../core/errors.js";
import * as bun from "../core/bundles.js";
import * as assistant from "../core/assistant.js";
import { systemHome } from "../core/home.js";
import type { ElementRow, DefinitionRow, RelationshipRow, RecordRow } from "../core/service.js";

type Marked<T> = T & { change?: string };
const el = (e: Marked<ElementRow>) => ({
  id: e.id, name: e.name, version: e.version, systemId: e.system_id, elementType: e.element_type,
  ...(e.change ? { change: e.change } : {}),
});
const rel = (r: RelationshipRow) => ({
  id: r.id, fromElementId: r.from_element_id, toElementId: r.to_element_id, verb: r.verb,
  from: { id: r.from_element_id, name: r.from_name, elementType: r.from_type, systemId: r.from_system_id },
  to: { id: r.to_element_id, name: r.to_name, elementType: r.to_type, systemId: r.to_system_id },
});
const def = (d: Marked<DefinitionRow>) => ({
  id: d.id, name: d.name, description: d.description, version: d.version,
  systemId: d.system_id, bundleId: d.bundle_id, ...(d.bundle_name ? { bundle: d.bundle_name } : {}),
  category: d.category, status: d.status, ...(d.change ? { change: d.change } : {}),
});
const bundleDto = (b: Marked<bun.BundleView>) => ({
  id: b.id, name: b.name, description: b.description, version: b.version, systemId: b.system_id, category: b.category,
  status: b.status, requirements: b.requirements, guardrails: b.guardrails, bundles: b.bundles,
  ...(b.change ? { change: b.change } : {}),
});
const recordDto = (record: RecordRow | null) =>
  record ? { id: record.id, elementId: record.element_id, body: record.body } : null;

// Translate a core failure into the HTTP shape the Console UI expects.
function fail(reply: FastifyReply, e: unknown) {
  if (e instanceof NotFound) return reply.code(404).send({ outcome: "Not Found" });
  if (e instanceof NoSuchRevision) return reply.code(404).send({ outcome: "No Such Revision" });
  if (e instanceof NoSuchChangeSet) return reply.code(404).send({ outcome: "No Such Change Set" });
  if (e instanceof ElementRejected) return reply.code(422).send({ outcome: "Rejected", violations: e.violations });
  if (e instanceof InvalidDefinition) return reply.code(422).send({ outcome: "Rejected", violations: [e.message] });
  if (e instanceof NameTaken) return reply.code(422).send({ outcome: "Rejected", violations: [e.message] });
  if (e instanceof VersionConflict) {
    return reply.code(409).send({ outcome: "Version Conflict", currentVersion: e.currentVersion });
  }
  if (e instanceof BaselineMoved) return reply.code(409).send({ outcome: "Baseline Moved", moved: e.moved });
  if (e instanceof StillReferenced) return reply.code(409).send({ outcome: "Still Referenced", detail: e.message });
  if (e instanceof ChangeSetNotOpen || e instanceof OutsideChangeSetSystem || e instanceof NotADraft) {
    return reply.code(409).send({ outcome: "Change Set Not Open", detail: e.message });
  }
  throw e;
}

// Console Writes Name Their Modeler: the self-declared name the Console sends (x-contour-modeler),
// recorded as "<name> via Contour Console". Until proper authentication it labels, it does not prove.
function modeler(req: FastifyRequest): string {
  const raw = String(req.headers["x-contour-modeler"] ?? "");
  let name = "";
  try { name = decodeURIComponent(raw); } catch { name = raw; }
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
  return name ? `${name} via Contour Console` : "Contour Console";
}

const csOf = (req: FastifyRequest): string | null => {
  const q = (req.query as Record<string, string>)?.cs;
  const b = (req.body as Record<string, unknown> | undefined)?.cs;
  const v = typeof q === "string" && q ? q : typeof b === "string" && b ? b : null;
  return v;
};

// Save Element's direct write: the editor's element, record and the version it was opened at
// (Stale Writes Are Refused). Provenance is set here, never taken from the browser body.
function saveRequest(req: FastifyRequest) {
  const b = (req.body ?? {}) as Record<string, unknown>;
  return {
    element: b.element, record: b.record, relationships: b.relationships,
    expectedVersion: typeof b.expectedVersion === "number" ? b.expectedVersion : undefined,
    changeNote: typeof b.changeNote === "string" ? b.changeNote : undefined,
    changedBy: modeler(req),
  } as never;
}

// Save Element while a Change Set is active: stage the element into it instead.
async function stageElement(req: FastifyRequest, changeSetId: string, body: unknown = req.body) {
  const b = (body ?? {}) as { element?: { id?: string; name?: string; elementType?: string }; record?: unknown; expectedVersion?: number };
  const e = b.element ?? {};
  const staged = await cs.stageChange({
    changeSetId, targetKind: "Element", operation: "store", id: e.id || null,
    payload: { name: e.name, elementType: e.elementType, record: b.record ?? {} },
    expectedVersion: typeof b.expectedVersion === "number" ? b.expectedVersion : null,
    stagedBy: modeler(req),
  });
  return { outcome: "Staged", element: { id: staged.targetId, name: e.name, version: staged.baseVersion, elementType: e.elementType, change: staged.baseVersion === 0 ? "added" : "changed" } };
}

export async function registerBffApi(app: FastifyInstance): Promise<void> {
  // --- Explore Models -> Search Specifications ---
  app.get("/bff/explore", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const { items, total } = await svc.searchSpecifications({
        query: q.query, elementType: q.elementType, name: q.name, systemId: q.systemId,
        page: q.page ? Number(q.page) : 1, pageSize: q.pageSize ? Number(q.pageSize) : 20,
      });
      return { items, total };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Open Model -> Retrieve System Scope (through the selected Change Set, if any) ---
  app.get("/bff/model/:systemId", async (req, reply) => {
    try {
      const systemId = (req.params as { systemId: string }).systemId;
      const c = csOf(req);
      if (c) return await proj.retrieveSystemScopeThrough(systemId, c);
      const { system, elements } = await svc.retrieveSystemScope(systemId);
      return { system, elements };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Read Element -> Retrieve Element ---
  app.get("/bff/elements/:id", async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const c = csOf(req);
      const { element, record, relationships } = c ? await proj.retrieveElementThrough(id, c) : await svc.retrieveElement(id);
      return { element: el(element), record: recordDto(record), relationships: relationships.map(rel) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Read Element -> Retrieve Elements (cross-reference hydration) ---
  app.post("/bff/elements/batch", async (req, reply) => {
    try {
      const ids = ((req.body as { ids?: string[] })?.ids) || [];
      const c = csOf(req);
      const got = c ? await proj.retrieveElementsThrough(ids, c) : await svc.retrieveElements(ids);
      return got.map((g) => ({
        element: el(g.element), record: recordDto(g.record), relationships: g.relationships.map(rel),
      }));
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Read Element -> Export Graph (Diagram View) ---
  app.get("/bff/graph/:id", async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const c = csOf(req);
      const v = (req.query as Record<string, string>).view as GraphView;
      const view: GraphView = GRAPH_VIEWS.includes(v) ? v : "functions";
      return { graph: c ? await exportGraphWithChanges(id, c, view) : await exportGraph(id, view) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Search Requirements / Search Guardrails ---
  app.get("/bff/requirements", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      return (await svc.searchRequirements(q.query || "", q.systemId || null)).map(def);
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.get("/bff/guardrails", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      return (await svc.searchGuardrails(q.query || "", q.systemId || null)).map(def);
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Open Model -> Resolve Requirements / Resolve Guardrails / Resolve Bundles (through a Change Set, if any) ---
  // A System's names resolve within that System: the Console names it (systemId), or the Change Set read through does.
  // With `all`, every one the System holds (a Bundle: every one it reaches), referenced or not.
  const resolver = (kind: "Requirement" | "Guardrail" | "Bundle") => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = (req.body as { names?: string[]; systemId?: string; all?: boolean }) || {};
      const all = body.all === true;
      const names = all ? null : body.names || [];
      const c = csOf(req);
      if (kind === "Bundle") {
        if (c) return (await proj.resolveBundlesThrough(names, c, body.systemId)).map(bundleDto);
        if (!body.systemId) return [];
        return (await (names === null ? bun.allBundles(body.systemId) : bun.resolveBundles(names, body.systemId))).map(bundleDto);
      }
      if (c) return (await (kind === "Requirement" ? proj.resolveRequirementsThrough : proj.resolveGuardrailsThrough)(names, c, body.systemId)).map(def);
      if (!body.systemId) return [];
      if (names === null) return (await (kind === "Requirement" ? svc.allRequirements : svc.allGuardrails)(body.systemId)).map(def);
      return (await (kind === "Requirement" ? svc.resolveRequirements : svc.resolveGuardrails)(names, body.systemId)).map(def);
    } catch (e) {
      return fail(reply, e);
    }
  };
  app.post("/bff/requirements/resolve", resolver("Requirement"));
  app.post("/bff/guardrails/resolve", resolver("Guardrail"));
  app.post("/bff/bundles/resolve", resolver("Bundle"));
  app.get("/bff/bundles", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      return (await bun.searchBundles(q.query || "", q.systemId || null)).map(bundleDto);
    } catch (e) {
      return fail(reply, e);
    }
  });
  // What binds one element: its effective set with provenance (through a Change Set, if any).
  app.get("/bff/effective/:id", async (req, reply) => {
    try {
      return await cs.resolveEffectiveSet((req.params as { id: string }).id, csOf(req));
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Save Element: direct (Store Element), or staged into the active Change Set (Stage Change) ---
  const save = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const changeSetId = (req.body as Record<string, unknown>)?.changeSetId;
      if (typeof changeSetId === "string" && changeSetId) return await stageElement(req, changeSetId);
      const stored = await svc.storeElement(saveRequest(req));
      return { outcome: "Saved", element: el(stored) };
    } catch (e) {
      return fail(reply, e);
    }
  };
  app.post("/bff/elements", save);
  app.post("/bff/elements/:id", save);

  // --- View Element History -> List Element Versions / Diff Element ---
  app.get("/bff/elements/:id/versions", async (req, reply) => {
    try {
      const items = await svc.listElementVersions((req.params as { id: string }).id);
      return { items };
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.get("/bff/elements/:id/diff", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const num = (v?: string) => (v && /^\d+$/.test(v) ? Number(v) : undefined);
      return await svc.diffElement((req.params as { id: string }).id, num(q.from), num(q.to));
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Review Change Set -> List Change Sets / Preview Change Set ---
  app.get("/bff/systems/:id/change-sets", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const ids = q.elements ? q.elements.split(",").filter(Boolean) : null;
      const items = await cs.listChangeSets((req.params as { id: string }).id, null, ids);
      return { items: items.filter((x) => x.changeSet.status !== "abandoned") };
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.get("/bff/change-sets/:id", async (req, reply) => {
    try {
      return await cs.previewChangeSet((req.params as { id: string }).id);
    } catch (e) {
      return fail(reply, e);
    }
  });
  // A Change Set's summary (title, status, System, how many changes it stages) — cheap, no diff.
  app.get("/bff/change-sets/:id/summary", async (req, reply) => {
    try {
      return await cs.changeSetSummary((req.params as { id: string }).id);
    } catch (e) {
      return fail(reply, e instanceof NotFound ? new NoSuchChangeSet() : e);
    }
  });

  // --- Start Change Set -> Open Change Set (+ Stage Change for the edit in hand) ---
  app.post("/bff/change-sets", async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { systemId?: string; title?: string; ticket?: string; first?: Record<string, unknown> };
      if (!b.title?.trim()) return reply.code(422).send({ outcome: "Rejected", violations: ["A Change Set needs a title."] });
      const opened = await cs.openChangeSet({ systemId: String(b.systemId), title: b.title, ticket: b.ticket, openedBy: modeler(req) });
      let first: unknown = null;
      let firstConflict: number | null = null;
      if (b.first) {
        try {
          first = await stageElement(req, opened.id, b.first);
        } catch (e) {
          if (!(e instanceof VersionConflict)) throw e;
          firstConflict = e.currentVersion; // Start Change Set's Version Conflict: open and active, edit not staged
        }
      }
      return { outcome: "Started", changeSet: opened, first, ...(firstConflict != null ? { firstConflict } : {}) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Commit Change Set In View -> Commit Change Set ---
  app.post("/bff/change-sets/:id/commit", async (req, reply) => {
    try {
      const done = await cs.commitChangeSet((req.params as { id: string }).id, { committedBy: modeler(req) });
      return { outcome: "Committed", changeSet: done };
    } catch (e) {
      if (e instanceof NotFound) return fail(reply, new NoSuchChangeSet());
      return fail(reply, e);
    }
  });

  // --- Revert Change Set In View -> Delete Change Set (the Console asks for confirmation first) ---
  app.delete("/bff/change-sets/:id", async (req, reply) => {
    try {
      await cs.deleteChangeSet((req.params as { id: string }).id);
      return { outcome: "Reverted" };
    } catch (e) {
      if (e instanceof NotFound) return fail(reply, new NoSuchChangeSet());
      return fail(reply, e);
    }
  });

  // --- Check Model in View -> Check Model, or (an open draft selected) Preview Change Set ---
  app.get("/bff/check/:systemId", async (req, reply) => {
    try {
      const systemId = (req.params as { systemId: string }).systemId;
      if (!(await svc.systemExists(systemId))) return reply.code(404).send({ outcome: "No Such System" });
      const c = csOf(req);
      if (c) {
        const s = await cs.changeSetSummary(c).catch(() => { throw new NoSuchChangeSet(); });
        if (s.status === "draft" && s.systemId === systemId) {
          // The draft's verdict: what committing it would introduce, and the gaps it would open.
          const p = await cs.previewChangeSet(c);
          const contradictions = [
            ...p.moved.map((m) => ({ rule: "baseline moved", finding: `${m.name} changed since it was staged (v${m.baseVersion} → v${m.currentVersion}).` })),
            ...p.rejected.map((r) => ({ rule: "rejected", finding: r })),
            ...p.contradictions,
          ];
          return { contradictions, gaps: p.gaps, draft: { id: c, wouldCommit: p.wouldCommit } };
        }
      }
      return await checkModel(systemId);
    } catch (e) {
      return fail(reply, e);
    }
  });

  // The version a definition was opened at (0 for a new one): a write over someone else's newer
  // save is refused (Stale Writes Are Refused).
  const versionOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);

  // --- Define Requirement or Guardrail -> Store Requirement / Store Guardrail, or Stage Change ---
  const define = (kind: "Requirement" | "Guardrail") => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = req.body as {
        name: string; description: string; changeSetId?: string; systemId?: string; bundleId?: string;
        category?: string | null; status?: string; expectedVersion?: number;
      };
      const expectedVersion = versionOf(body.expectedVersion);
      if (body.changeSetId) {
        const staged = await cs.stageChange({
          changeSetId: body.changeSetId, targetKind: kind, operation: "store", id,
          payload: { name: body.name, description: body.description, category: body.category, status: body.status },
          expectedVersion: expectedVersion ?? null, stagedBy: modeler(req),
        });
        return { outcome: "Staged", definition: { id: staged.targetId, name: body.name, description: body.description, category: body.category ?? null, status: body.status ?? "active", version: staged.baseVersion } };
      }
      const store = kind === "Requirement" ? svc.storeRequirement : svc.storeGuardrail;
      const d = await store(id, body.name, body.description, {
        changedBy: modeler(req), home: { systemId: body.systemId, bundleId: body.bundleId }, category: body.category, status: body.status,
        expectedVersion,
      });
      return { outcome: "Defined", definition: def(d) };
    } catch (e) {
      return fail(reply, e);
    }
  };
  app.put("/bff/requirements/:id", define("Requirement"));
  app.put("/bff/guardrails/:id", define("Guardrail"));

  // --- Define Bundle -> Store Bundle, or Stage Change ---
  // A Bundle defined in the Console is a System Bundle: its home is the System being worked in.
  app.put("/bff/bundles/:id", async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = req.body as {
        name: string; description?: string; category?: string | null; status?: string; systemId?: string; changeSetId?: string;
        requirements?: string[]; guardrails?: string[]; bundles?: string[]; expectedVersion?: number;
      };
      const expectedVersion = versionOf(body.expectedVersion);
      const lists = { requirements: body.requirements ?? [], guardrails: body.guardrails ?? [], bundles: body.bundles ?? [] };
      if (body.changeSetId) {
        const staged = await cs.stageChange({
          changeSetId: body.changeSetId, targetKind: "Bundle", operation: "store", id,
          payload: { name: body.name, description: body.description ?? "", category: body.category, status: body.status, ...lists },
          expectedVersion: expectedVersion ?? null, stagedBy: modeler(req),
        });
        return { outcome: "Staged", bundle: { id: staged.targetId, name: body.name, version: staged.baseVersion } };
      }
      // Never a global Bundle: the shared library is not edited from a System's Console.
      if (!body.systemId) {
        return reply.code(422).send({ outcome: "Rejected", violations: ["A Bundle defined in the Console needs the System it belongs to."] });
      }
      const b = await bun.storeBundle(
        { id, name: body.name, description: body.description ?? "", category: body.category, status: body.status, systemId: body.systemId, ...lists },
        { changedBy: modeler(req), expectedVersion },
      );
      return { outcome: "Defined", bundle: bundleDto(b) };
    } catch (e) {
      return fail(reply, e);
    }
  });

  // --- Delete Definition -> Delete Requirement / Delete Guardrail / Delete Bundle, or Stage Change ---
  // The Console asks for confirmation first. History is kept: the core records a final version marked deleted.
  const remove = (kind: "Requirement" | "Guardrail" | "Bundle") => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as { name?: string; systemId?: string; changeSetId?: string; expectedVersion?: number };
      const expectedVersion = versionOf(body.expectedVersion);
      if (!body.name) return reply.code(422).send({ outcome: "Rejected", violations: ["Name the definition to delete."] });
      if (body.changeSetId) {
        await cs.stageChange({
          changeSetId: body.changeSetId, targetKind: kind, operation: "delete", id,
          payload: { name: body.name }, expectedVersion: expectedVersion ?? null, stagedBy: modeler(req),
        });
        return { outcome: "Staged" };
      }
      const opts = { changedBy: modeler(req), expectedVersion };
      const gone = kind === "Bundle"
        ? await bun.deleteBundle(body.name, opts)
        : await (kind === "Requirement" ? svc.deleteRequirement : svc.deleteGuardrail)(body.name, { systemId: body.systemId }, opts);
      return { outcome: gone ? "Deleted" : "Already Absent" };
    } catch (e) {
      return fail(reply, e);
    }
  };
  app.delete("/bff/requirements/:id", remove("Requirement"));
  app.delete("/bff/guardrails/:id", remove("Guardrail"));
  app.delete("/bff/bundles/:id", remove("Bundle"));

  // --- Read Assistant Settings / Run Assistant Skill (Ask The Assistant) ---
  // Read-only. The settings never carry a credential; a run never writes (Assistant Is Read Only).
  const ruleOf = (v: unknown) => {
    const x = (v ?? {}) as Record<string, unknown>;
    return ["Requirement", "Guardrail", "Bundle"].includes(String(x.kind)) && typeof x.name === "string" && x.name
      ? { kind: String(x.kind), name: x.name.replace(/\s+/g, " ").slice(0, 200) } : null;
  };
  app.get("/bff/assistant/settings", async () => assistant.readAssistantSettings());
  app.get("/bff/assistant/scope", async (req, reply) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const added = (q.added ?? "").split(",").filter(Boolean);
      return { elements: await assistant.suggestScope(q.systemId ?? "", q.elementId || null, added, q.changeSetId || null) };
    } catch (e) {
      if (e instanceof assistant.AssistantOutcome) return reply.code(404).send({ outcome: e.outcome, detail: e.message });
      return fail(reply, e);
    }
  });
  // With `stream`, the answer is sent as it is written, one JSON object a line: `text` and `read`
  // events, then the `result`. Closing the request stops the provider.
  app.post("/bff/assistant/run", async (req, reply) => {
    const stop = new AbortController();
    reply.raw.on("close", () => { if (!reply.raw.writableFinished) stop.abort(); });
    let streaming = false;
    const line = (o: unknown) => {
      if (reply.raw.destroyed) return;
      if (!streaming) {
        streaming = true;
        reply.hijack();
        reply.raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" });
      }
      reply.raw.write(`${JSON.stringify(o)}\n`);
    };
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const s = (v: unknown) => (typeof v === "string" && v ? v : null);
      if (!s(b.systemId)) return reply.code(404).send({ outcome: "No Such System" });
      const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
      const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol ?? "http").split(",")[0];
      const result = await assistant.runAssistantSkill({
        systemId: s(b.systemId)!, changeSetId: s(b.changeSetId),
        elementIds: Array.isArray(b.elementIds) ? b.elementIds.filter((x): x is string => typeof x === "string" && !!x) : [],
        rule: ruleOf(b.rule),
        history: Array.isArray(b.history) ? b.history.map((x) => (x ?? {}) as Record<string, unknown>)
          .map((x) => ({ request: String(x.request ?? ""), answer: String(x.answer ?? "") })) : [],
        request: typeof b.request === "string" ? b.request.slice(0, 4000) : "",
        ask: b.ask === true, address: host ? `${proto}://${host}/mcp` : null,
      }, b.stream === true ? { onEvent: line, signal: stop.signal } : {});
      if (b.stream !== true) return result;
      line({ type: "result", result });
      reply.raw.end();
    } catch (e) {
      // Once the stream has begun there is no status left to send; say it in the stream.
      if (streaming) {
        if (!stop.signal.aborted) req.log.error(e);
        line({ type: "error" });
        reply.raw.end();
        return;
      }
      if (e instanceof assistant.AssistantOutcome) return reply.code(404).send({ outcome: e.outcome, detail: e.message });
      return fail(reply, e);
    }
  });

  // --- View System Home: one System at a glance (verdict, queue, Change Sets, baselines, neighbours). Read-only. ---
  app.get("/bff/systems/:id/home", async (req, reply) => {
    try {
      return await systemHome((req.params as { id: string }).id, csOf(req));
    } catch (e) {
      if (e instanceof NotFound) return reply.code(404).send({ outcome: "No Such System" });
      return fail(reply, e);
    }
  });
}
