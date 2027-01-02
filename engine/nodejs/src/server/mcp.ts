// Contour MCP Server — Model Context Protocol access for AI Agents, reading and
// storing Contour specifications as tools. Serves the AI Agent. Same engine
// Functions (core/service) as the Console — one core for every actor.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as svc from "../core/service.js";
import * as cs from "../core/changeSets.js";
import * as proj from "../core/projection.js";
import { checkModel } from "../core/checkModel.js";
import * as plan from "../core/plan.js";
import * as bun from "../core/bundles.js";
import { exportGraph, GRAPH_VIEWS } from "../core/render.js";
import { exportGraphWithChanges } from "../core/graphHistory.js";
import {
  BaselineMoved, ChangeSetNotOpen, ElementRejected, InvalidDefinition, NameTaken, NoSuchRevision, NotADraft, NotCommitted,
  NoSuchChangeSet, NotFound, OutsideChangeSetSystem, StillReferenced, UnmergedBranches, VersionConflict,
} from "../core/errors.js";
import type { ElementRow, DefinitionRow, RelationshipRow } from "../core/service.js";

const el = (e: ElementRow & { change?: string }) => ({
  id: e.id, name: e.name, version: e.version, systemId: e.system_id, elementType: e.element_type,
  ...(e.change ? { change: e.change } : {}),
});
const rel = (r: RelationshipRow) => ({
  id: r.id, fromElementId: r.from_element_id, toElementId: r.to_element_id, verb: r.verb,
  from: { id: r.from_element_id, name: r.from_name, elementType: r.from_type, systemId: r.from_system_id },
  to: { id: r.to_element_id, name: r.to_name, elementType: r.to_type, systemId: r.to_system_id },
});
const def = (d: DefinitionRow & { change?: string }) => ({
  id: d.id, name: d.name, description: d.description, version: d.version,
  systemId: d.system_id, bundleId: d.bundle_id, ...(d.bundle_name ? { bundle: d.bundle_name } : {}),
  category: d.category, status: d.status, ...(d.change ? { change: d.change } : {}),
});
const bundleDto = (b: bun.BundleView & { change?: string }) => ({
  id: b.id, name: b.name, description: b.description, version: b.version, systemId: b.system_id, category: b.category,
  status: b.status, requirements: b.requirements, guardrails: b.guardrails, bundles: b.bundles,
  ...(b.change ? { change: b.change } : {}),
});
const HOME = {
  systemId: z.string().optional().describe("The home System of the definition (its own Requirement or Guardrail). Exactly one of systemId / bundleId names the home."),
  bundleId: z.string().optional().describe("The home global Bundle (a member of the shared library)."),
};
const noSuchCs = (e: unknown) => (e instanceof NoSuchChangeSet ? text({ outcome: "No Such Change Set", detail: e.message }) : null);
const text = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] });
const versionDto = (v: svc.ElementVersionRow | svc.DefinitionVersionRow) => ({
  version: v.version, name: v.name, current: v.current, deleted: v.deleted, changeNote: v.changeNote,
  changedBy: v.changedBy, authoredAt: v.createdAt, changeSetId: v.changeSetId,
  ...("changeSetTitle" in v ? { changeSetTitle: v.changeSetTitle } : {}),
});

// Provenance and the stale-write check every write tool shares.
const BY = "Contour MCP Server";
const EXPECTED_VERSION =
  "The version you read (0 if the item should not exist yet). When the stored item has moved on, nothing is written and the outcome is Version Conflict with currentVersion. Omit to skip the check.";
const conflict = (e: VersionConflict) =>
  text({ outcome: "Version Conflict", currentVersion: e.currentVersion, detail: e.message });
const writeArgs = {
  changeNote: z.string().optional(),
  expectedVersion: z.number().int().min(0).optional().describe(EXPECTED_VERSION),
};

const planFailure = (e: unknown) => {
  if (e instanceof NotFound) return text({ outcome: "System Not Found", detail: e.message });
  if (e instanceof OutsideChangeSetSystem) return text({ outcome: "Outside Change Set System", detail: e.message });
  return noSuchCs(e) ?? (() => { throw e; })();
};

export function buildMcpServer(): McpServer {
  const mcp = new McpServer({ name: "contour-engine", version: "0.7.0" });

  mcp.tool("store_element",
    "Store one Contour element — its record and the relationships where it is the 'from' side. Every element but a System names its System (systemId); names are unique within a System. Record references (groups, performs, owns, produces, exposes, an Actor's uses, a Function's steps) and outgoing edges are reconciled both ways. Validates, persists, announces.",
    {
      name: z.string(), elementType: z.string(),
      record: z.record(z.any()).optional(), relationships: z.array(z.record(z.any())).optional(),
      id: z.string().optional(), systemId: z.string().optional(),
      changeNote: z.string().optional(),
      expectedVersion: z.number().int().min(0).optional().describe(EXPECTED_VERSION),
    },
    async (a) => {
      try {
        const el2 = await svc.storeElement({
          element: { id: a.id, name: a.name, elementType: a.elementType as never, systemId: a.systemId },
          record: a.record ?? {}, relationships: (a.relationships ?? []) as never,
          changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion,
        });
        return text({ outcome: "Stored", element: el(el2) });
      } catch (e) {
        if (e instanceof ElementRejected) return text({ outcome: "Rejected", violations: e.violations });
        if (e instanceof VersionConflict) return conflict(e);
        throw e;
      }
    });

  mcp.tool("delete_element",
    "Remove one stored element, its record and every relationship referencing it. Its version history is kept: a final version marked deleted is recorded.",
    { id: z.string(), changeNote: z.string().optional(), expectedVersion: z.number().int().min(0).optional().describe(EXPECTED_VERSION) },
    async (a) => {
      try {
        const gone = await svc.deleteElement(a.id, { changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion });
        return text({ outcome: gone ? "Deleted" : "Already Absent" });
      } catch (e) {
        if (e instanceof VersionConflict) return conflict(e);
        throw e;
      }
    });

  mcp.tool("retrieve_element",
    "Return one stored element by id — its record plus immediate relationships. With version, the element as it was at that version (its body and the outgoing relationships that version recorded), a removed element's included.",
    { id: z.string(), version: z.number().int().min(1).optional(), changeSetId: z.string().optional().describe("Read through this Change Set: a draft is overlaid (staged records in place of current ones, marked added/removed/changed; derived relationships stay the baseline's); a committed one is the current model marked with what it changed.") },
    async (a) => {
      try {
        const { element, record, relationships } = a.changeSetId && a.version == null
          ? await proj.retrieveElementThrough(a.id, a.changeSetId)
          : await svc.retrieveElement(a.id, a.version);
        return text({
          outcome: "Found", element: el(element),
          record: record ? { id: record.id, elementId: record.element_id, body: record.body } : null,
          relationships: relationships.map(rel),
        });
      } catch (e) {
        if (e instanceof NotFound) return text({ outcome: "Not Found", detail: String(e.message) });
        if (e instanceof NoSuchRevision) return text({ outcome: "No Such Revision", detail: e.message });
        return noSuchCs(e) ?? (() => { throw e; })();
      }
    });

  mcp.tool("list_element_versions",
    "List every version of one element, newest first — version, name, change note, who wrote it, when, its Change Set and whether it is the removal. A removed element's history is still listed. Pick two versions to compare with diff_element.",
    { id: z.string() },
    async (a) => {
      try { return text({ outcome: "Listed", items: (await svc.listElementVersions(a.id)).map(versionDto) }); }
      catch (e) { if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message }); throw e; }
    });

  mcp.tool("list_definition_versions",
    "List every version of one Requirement, Guardrail or Bundle by name, newest first — its name and description then, change note, who wrote it, when and whether it is the removal. Name the home (systemId or bundleId) when the name exists in several.",
    { kind: z.enum(["Requirement", "Guardrail", "Bundle"]), name: z.string(), ...HOME },
    async (a) => {
      try {
        const items = (await svc.listDefinitionVersions(a.kind, a.name, { systemId: a.systemId, bundleId: a.bundleId })).map((v) => ({ ...versionDto(v), description: v.description }));
        return text({ outcome: "Listed", items });
      } catch (e) { if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message }); throw e; }
    });

  mcp.tool("diff_definition",
    "Compare two versions of one Requirement, Guardrail or Bundle: old and new name and text (and what a Bundle held), plus every element in every System that references it (impact) — their records did not change, but what they must satisfy did. Omitted toVersion = latest, omitted fromVersion = the one before.",
    {
      kind: z.enum(["Requirement", "Guardrail", "Bundle"]), name: z.string(), ...HOME,
      fromVersion: z.number().int().min(1).optional(), toVersion: z.number().int().min(1).optional(),
    },
    async (a) => {
      try { return text({ outcome: "Diffed", ...(await svc.diffDefinition(a.kind, a.name, a.fromVersion, a.toVersion, { systemId: a.systemId, bundleId: a.bundleId })) }); }
      catch (e) {
        if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message });
        if (e instanceof NoSuchRevision) return text({ outcome: "No Such Revision", detail: e.message });
        throw e;
      }
    });

  mcp.tool("retrieve_elements",
    "Return the full records of a set of elements by id in a bounded number of queries (not one per element): each found element with its record and immediate relationships. Ids with no element are simply absent.",
    { ids: z.array(z.string()), changeSetId: z.string().optional().describe("Read through this Change Set: a draft is overlaid (staged records in place of current ones, marked added/removed/changed; derived relationships stay the baseline's); a committed one is the current model marked with what it changed.") },
    async (a) => {
      let got;
      try { got = a.changeSetId ? await proj.retrieveElementsThrough(a.ids, a.changeSetId) : await svc.retrieveElements(a.ids); }
      catch (e) { return noSuchCs(e) ?? (() => { throw e; })(); }
      return text({
        outcome: "Found",
        items: got.map((g) => ({
          element: el(g.element),
          record: g.record ? { id: g.record.id, elementId: g.record.element_id, body: g.record.body } : null,
          relationships: g.relationships.map(rel),
        })),
      });
    });

  mcp.tool("retrieve_system_scope",
    "Return a light, batch index of one System's scope — the System and every element in it — for building the System's tree. Each entry carries only the summary (id, name, elementType) and the record's reference lists the tree nests by (uses, requirements, guardrails); no full record body and no relationships (fetch those per element with retrieve_element). Read in a bounded number of queries, not one per element.",
    { systemId: z.string(), changeSetId: z.string().optional().describe("Read through this Change Set: a draft is overlaid (staged records in place of current ones, marked added/removed/changed; derived relationships stay the baseline's); a committed one is the current model marked with what it changed.") },
    async (a) => {
      try {
        const scope = a.changeSetId ? await proj.retrieveSystemScopeThrough(a.systemId, a.changeSetId) : await svc.retrieveSystemScope(a.systemId);
        return text({ outcome: "Retrieved", ...scope });
      }
      catch (e) { if (e instanceof NotFound) return text({ outcome: "System Not Found", detail: String(e.message) }); return noSuchCs(e) ?? (() => { throw e; })(); }
    });

  mcp.tool("check_model_tool", "Check one stored System — everything scoped to it: contradictions and gaps, separately.",
    { systemId: z.string() },
    async (a) => {
      if (!(await svc.systemExists(a.systemId))) return text({ outcome: "System Not Found" });
      const { contradictions, gaps } = await checkModel(a.systemId);
      return text({ outcome: "Checked", contradictions, gaps });
    });

  mcp.tool("diff_element",
    "Compare two stored versions of one element (a System included, a removed element too) and return a typed, field-keyed delta — what changed in the record keyed by its own fields and relationship verbs, steps compared step by step, plus changes to the element's name, type, System, outgoing relationships and removal — each change carrying a code implication, with the from/to bodies. Omitted toVersion = latest, omitted fromVersion = the one before. Read-only.",
    { id: z.string(), fromVersion: z.number().int().min(1).optional(), toVersion: z.number().int().min(1).optional() },
    async (a) => {
      try {
        const d = await svc.diffElement(a.id, a.fromVersion, a.toVersion);
        return text({ outcome: "Diffed", ...d });
      } catch (e) {
        if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message });
        if (e instanceof NoSuchRevision) return text({ outcome: "No Such Revision", detail: e.message });
        throw e;
      }
    });

  const defTools = (kind: "Requirement" | "Guardrail") => {
    const lower = kind.toLowerCase();
    const store = kind === "Requirement" ? svc.storeRequirement : svc.storeGuardrail;
    const retrieve = kind === "Requirement" ? svc.retrieveRequirement : svc.retrieveGuardrail;
    const remove = kind === "Requirement" ? svc.deleteRequirement : svc.deleteGuardrail;
    mcp.tool(`store_${lower}`,
      `Store one ${kind} definition — id, name, description, and (when new) its home: a System (systemId) or a global Bundle (bundleId). Names are unique within the home. Optional category and status (active | deprecated). Every write records a version with its change note.`,
      { id: z.string(), name: z.string(), description: z.string(), ...HOME, category: z.string().optional(), status: z.enum(["active", "deprecated"]).optional(), ...writeArgs },
      async (a) => {
        try {
          const d = await store(a.id, a.name, a.description, {
            changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion,
            home: { systemId: a.systemId, bundleId: a.bundleId }, category: a.category, status: a.status,
          });
          return text({ outcome: "Stored", [lower]: def(d) });
        } catch (e) {
          if (e instanceof InvalidDefinition) return text({ outcome: "Invalid", detail: e.message });
          if (e instanceof NameTaken) return text({ outcome: "Name Taken", detail: e.message });
          if (e instanceof VersionConflict) return conflict(e);
          throw e;
        }
      });
    mcp.tool(`retrieve_${lower}`, `Return one ${kind} definition by name within its home (systemId or bundleId; may be omitted when the name is unambiguous).`,
      { name: z.string(), ...HOME },
      async (a) => {
        try { return text({ outcome: "Found", [lower]: def(await retrieve(a.name, { systemId: a.systemId, bundleId: a.bundleId })) }); }
        catch (e) {
          if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message });
          if (e instanceof InvalidDefinition) return text({ outcome: "Invalid", detail: e.message });
          throw e;
        }
      });
    mcp.tool(`delete_${lower}`, `Remove one ${kind} definition of the given home. Refused while an element or System Bundle still references it. Its version history is kept: a final version marked deleted is recorded.`,
      { name: z.string(), ...HOME, ...writeArgs },
      async (a) => {
        try {
          const gone = await remove(a.name, { systemId: a.systemId, bundleId: a.bundleId }, { changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion });
          return text({ outcome: gone ? "Deleted" : "Already Absent" });
        } catch (e) {
          if (e instanceof StillReferenced) return text({ outcome: "Still Referenced", detail: e.message });
          if (e instanceof InvalidDefinition) return text({ outcome: "Invalid", detail: e.message });
          if (e instanceof VersionConflict) return conflict(e);
          throw e;
        }
      });
  };
  defTools("Requirement");
  defTools("Guardrail");

  // --- Bundles (contour.md 3.6) ---
  mcp.tool("store_bundle",
    "Store one Bundle: a named set of Requirements and Guardrails applied whole wherever an element lists it in `bundles`. A System Bundle (systemId given when new) groups that System's own Requirements and Guardrails by name (requirements, guardrails) and may include its other Bundles and any global Bundle (bundles). A global Bundle (no systemId) holds its own members — store them with store_requirement / store_guardrail and bundleId — and includes only global Bundles. Bundle names are unique across the library and every System; a Bundle never includes itself. Omitted lists are left unchanged.",
    {
      id: z.string().optional(), name: z.string(), description: z.string().optional(), category: z.string().optional(),
      status: z.enum(["active", "deprecated"]).optional(), systemId: z.string().optional(),
      requirements: z.array(z.string()).optional(), guardrails: z.array(z.string()).optional(), bundles: z.array(z.string()).optional(),
      ...writeArgs,
    },
    async (a) => {
      try {
        return text({ outcome: "Stored", bundle: bundleDto(await bun.storeBundle(
          { id: a.id, name: a.name, description: a.description, category: a.category, status: a.status, systemId: a.systemId,
            requirements: a.requirements, guardrails: a.guardrails, bundles: a.bundles },
          { changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion })) });
      } catch (e) {
        if (e instanceof InvalidDefinition) return text({ outcome: "Invalid", detail: e.message });
        if (e instanceof NameTaken) return text({ outcome: "Name Taken", detail: e.message });
        if (e instanceof VersionConflict) return conflict(e);
        throw e;
      }
    });

  mcp.tool("retrieve_bundle", "Return one Bundle by name, with the Requirements and Guardrails it holds and the Bundles it includes (by name).",
    { name: z.string() },
    async (a) => {
      try { return text({ outcome: "Found", bundle: bundleDto(await bun.retrieveBundle(a.name)) }); }
      catch (e) { if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message }); throw e; }
    });

  mcp.tool("delete_bundle", "Remove one Bundle. Refused while an element names it or another Bundle includes it. A global Bundle's members go with it. Version history is kept.",
    { name: z.string(), ...writeArgs },
    async (a) => {
      try {
        const gone = await bun.deleteBundle(a.name, { changeNote: a.changeNote, changedBy: BY, expectedVersion: a.expectedVersion });
        return text({ outcome: gone ? "Deleted" : "Already Absent" });
      } catch (e) {
        if (e instanceof StillReferenced) return text({ outcome: "Still Referenced", detail: e.message });
        if (e instanceof VersionConflict) return conflict(e);
        throw e;
      }
    });

  mcp.tool("search_bundles", "Find Bundles by free text; with systemId, that System's Bundles and the global ones.",
    { query: z.string(), systemId: z.string().optional() },
    async (a) => text({ outcome: "Found", items: (await bun.searchBundles(a.query, a.systemId)).map(bundleDto) }));

  mcp.tool("resolve_bundles", "Resolve the Bundles a System can reach (its own and the global ones) by an exact set of names in a bounded number of queries. Names with no match are simply absent.",
    { names: z.array(z.string()), systemId: z.string().optional().describe("The System. Optional when changeSetId is given (that Change Set's System)."), changeSetId: z.string().optional() },
    async (a) => {
      try {
        if (a.changeSetId) return text({ outcome: "Resolved", items: (await proj.resolveBundlesThrough(a.names, a.changeSetId, a.systemId)).map(bundleDto) });
        if (!a.systemId) return text({ outcome: "System Required", detail: "Name the System whose Bundles to resolve." });
        return text({ outcome: "Resolved", items: (await bun.resolveBundles(a.names, a.systemId)).map(bundleDto) });
      } catch (e) { return noSuchCs(e) ?? (() => { throw e; })(); }
    });

  mcp.tool("resolve_effective_set",
    "What binds one element: its effective set (contour.md 3.6) — the Requirements it references directly or through Bundles; the Guardrails it references, takes through Bundles, or inherits from its System or Component; for an Interface also those of the Actor it serves — each entry with every path it arrived by (direct, via a Bundle, inherited from a container, from an Actor). With changeSetId, a draft Change Set is read applied (and rolled back). Read-only.",
    { id: z.string(), changeSetId: z.string().optional() },
    async (a) => {
      try { return text({ outcome: "Resolved", ...(await cs.resolveEffectiveSet(a.id, a.changeSetId)) }); }
      catch (e) {
        if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message });
        return noSuchCs(e) ?? changeSetFailure(e);
      }
    });

  mcp.tool("scope_change",
    "What a planned change can disturb, and what binds it, in one call. Name the elements the change touches. Returns them as touched, and as affected everything one step away, in any System: who calls, uses, exposes, reads, modifies, produces, consumes or depends on them, the Interfaces whose contract names a touched Data Object, and what a touched Component contains — each with why (because). Every element carries its effective set with provenance, as resolve_effective_set gives it. Names the System does not have are returned as unknown. Touching the System itself does not list all it contains. Read-only.",
    {
      systemId: z.string(), elements: z.array(z.string()).min(1).describe("Exact names of the elements the change touches."),
      changeSetId: z.string().optional().describe("Read a draft Change Set as if applied."),
    },
    async (a) => {
      try { return text({ outcome: "Scoped", ...(await plan.scopeChange(a.systemId, a.elements, a.changeSetId)) }); }
      catch (e) { return planFailure(e); }
    });

  const mark = z.enum(["new", "removed"]).optional().describe("new: the record change adds it. removed: the record change takes it away. Omit for what the record already has and keeps.");
  const planElement = z.object({ name: z.string(), elementType: z.enum(["System", "Component", "Interface", "Function", "Event", "DataObject", "Actor"]).optional(), mark });
  mcp.tool("check_plan",
    "Check a planned change (an OpenSpec change, a design) against the record. Give the names exactly as the plan has them; do not correct them first. problems: where they disagree — an element, rule or Function the record does not have, a rule that does not bind what the plan says, a rule that binds and the plan leaves out, a spec requirement with no Function, a Change Set that would be refused. pending: what becomes true once the record change is in. notListed: elements the change can disturb that the plan does not list; look at each. ok is true when there are no problems. Read-only.",
    {
      systemId: z.string(),
      touched: z.array(planElement), affected: z.array(planElement).optional(),
      rules: z.array(z.object({
        kind: z.enum(["Requirement", "Guardrail"]), name: z.string().describe("As resolve_effective_set names it; a global Bundle's member is 'Bundle › Name'."),
        binds: z.array(z.string()).optional().describe("Names of the plan's elements it binds. Omit for all of them."), mark,
      })).optional(),
      specs: z.array(z.object({ requirement: z.string(), function: z.string().optional() })).optional().describe("Each spec requirement and the Contour Function it says it details."),
      changesRecord: z.boolean().optional().describe("Whether the plan changes the record."),
      changeSetId: z.string().optional().describe("The Change Set holding the record change; a draft is read as if applied."),
      committed: z.boolean().optional().describe("Require the record change to be in: everything pending becomes a problem. Use before merging code."),
    },
    async ({ systemId, changeSetId, committed, ...p }) => {
      try { return text({ outcome: "Checked", ...(await plan.checkPlan(systemId, p, { changeSetId, committed })) }); }
      catch (e) { return planFailure(e); }
    });

  mcp.tool("search_specifications", "Find stored elements by free text and structural filters, one page at a time.",
    {
      query: z.string().optional(), elementType: z.string().optional(), name: z.string().optional(),
      exactName: z.string().optional(),
      systemId: z.string().optional(), componentId: z.string().optional(),
      page: z.number().optional(), pageSize: z.number().optional(),
    },
    async (a) => text({ outcome: "Found", ...(await svc.searchSpecifications(a)) }));

  mcp.tool("search_requirements", "Find Requirement definitions by free text; with systemId, only that System's own.",
    { query: z.string(), systemId: z.string().optional() },
    async (a) => text({ outcome: "Found", items: (await svc.searchRequirements(a.query, a.systemId)).map(def) }));

  mcp.tool("search_guardrails", "Find Guardrail definitions by free text; with systemId, only that System's own.",
    { query: z.string(), systemId: z.string().optional() },
    async (a) => text({ outcome: "Found", items: (await svc.searchGuardrails(a.query, a.systemId)).map(def) }));

  const RESOLVE_CS = z.string().optional().describe("Read through this Change Set: a draft is overlaid (staged records in place of current ones, marked added/removed/changed; derived relationships stay the baseline's); a committed one is the current model marked with what it changed.");
  const RESOLVE_SYS = z.string().optional().describe("The System whose own definitions to resolve (names are unique only within a System). Optional when changeSetId is given: that Change Set's System.");
  mcp.tool("resolve_requirements", "Resolve a System's own Requirement definitions by an exact set of names in one query (not one lookup per name). Names with no match are simply absent. A member of a global Bundle is never reached by its own name.",
    { names: z.array(z.string()), systemId: RESOLVE_SYS, changeSetId: RESOLVE_CS },
    async (a) => {
      try {
        if (a.changeSetId) return text({ outcome: "Resolved", items: (await proj.resolveRequirementsThrough(a.names, a.changeSetId, a.systemId)).map(def) });
        if (!a.systemId) return text({ outcome: "System Required", detail: "Name the System whose Requirements to resolve." });
        return text({ outcome: "Resolved", items: (await svc.resolveRequirements(a.names, a.systemId)).map(def) });
      } catch (e) { return noSuchCs(e) ?? (() => { throw e; })(); }
    });

  mcp.tool("resolve_guardrails", "Resolve a System's own Guardrail definitions by an exact set of names in one query (not one lookup per name). Names with no match are simply absent. A member of a global Bundle is never reached by its own name.",
    { names: z.array(z.string()), systemId: RESOLVE_SYS, changeSetId: RESOLVE_CS },
    async (a) => {
      try {
        if (a.changeSetId) return text({ outcome: "Resolved", items: (await proj.resolveGuardrailsThrough(a.names, a.changeSetId, a.systemId)).map(def) });
        if (!a.systemId) return text({ outcome: "System Required", detail: "Name the System whose Guardrails to resolve." });
        return text({ outcome: "Resolved", items: (await svc.resolveGuardrails(a.names, a.systemId)).map(def) });
      } catch (e) { return noSuchCs(e) ?? (() => { throw e; })(); }
    });

  mcp.tool("export_graph", "Export one stored element as a neutral graph (nodes + edges in Contour's own vocabulary, no notation): a System id yields the whole-System graph, any other element id yields a graph scoped to that element and its relationships. One-way and lossy (Contour §4) — a consumer turns the graph into views; the engine draws nothing. With view systems (a System id), the whole landscape as only Systems with derived depends-on / consumes edges (labelled by verb; count, hint, coupling call|event); with view components (a Component id), that Component, the Components it depends on and those that depend on it (any System), with the same derived edges. Edges are derived from stored uses and consumes, never stored; view is ignored for any other element. With changeSetId, the same projection marked with that Change Set's delta: nodes and edges it added or removed carry change: added | removed (removed ones put back from their recorded versions), elements it changed carry change: changed; a draft is shown as it would land; a committed one also reports movedSince — how many touched elements have changed since.",
    { id: z.string(), changeSetId: z.string().optional(), view: z.enum(GRAPH_VIEWS as unknown as [string, ...string[]]).optional() },
    async (a) => {
      try {
        const view = (a.view ?? "functions") as import("../core/render.js").GraphView;
        const graph = a.changeSetId ? await exportGraphWithChanges(a.id, a.changeSetId, view) : await exportGraph(a.id, view);
        return text({ outcome: "Exported", graph });
      } catch (e) {
        if (e instanceof NotFound) return text({ outcome: "Not Found" });
        if (e instanceof NoSuchChangeSet) return text({ outcome: "No Such Change Set", detail: e.message });
        throw e;
      }
    });

  // --- Change Sets: draft a change to one System, review it before and after, commit it as one unit.
  const changeSetFailure = (e: unknown) => {
    if (e instanceof NotFound) return text({ outcome: "Not Found", detail: e.message });
    if (e instanceof NotADraft) return text({ outcome: "Not A Draft", status: e.status, detail: e.message });
    if (e instanceof NotCommitted) return text({ outcome: "Not Committed", status: e.status, detail: e.message });
    if (e instanceof UnmergedBranches) return text({ outcome: "Unmerged Branches", unmerged: e.unmerged, detail: e.message });
    throw e;
  };

  mcp.tool("open_change_set",
    "Open a Change Set for one System: a named group of changes (to that System's elements and to the Requirement/Guardrail definitions they reference) that is staged apart from the model, reviewed with diff_change_set, and applied together by commit_change_set. Nothing staged is visible to any other read until it commits. Register the git branch(es) that will carry the code with link_change_set_branch; the merge into main then commits and implements it.",
    { systemId: z.string(), title: z.string().min(1), ticket: z.string().optional() },
    async (a) => {
      try { return text({ outcome: "Opened", changeSet: await cs.openChangeSet({ ...a, openedBy: BY }) }); }
      catch (e) { if (e instanceof NotFound) return text({ outcome: "System Not Found", detail: e.message }); throw e; }
    });

  mcp.tool("stage_change",
    "Stage one change in an open Change Set: store or delete an element of its System (payload { name, elementType, record, relationships? } — the same shape store_element takes; omit id for a new element and one is assigned), or store/delete a Requirement or Guardrail of that System (payload { name, description, category?, status? } / { name }) or a System Bundle (payload { name, description?, category?, status?, requirements?, guardrails?, bundles? } / { name }). Global Bundles and their members belong to no System and are never staged. Validity is decided on the merged state at commit, so staged elements may reference each other. Staging the same target again replaces its payload. expectedVersion, when given, must be the target's current version.",
    {
      changeSetId: z.string(),
      targetKind: z.enum(["Element", "Requirement", "Guardrail", "Bundle"]),
      operation: z.enum(["store", "delete"]),
      id: z.string().optional(),
      payload: z.record(z.any()).optional(),
      expectedVersion: z.number().int().min(0).optional().describe(EXPECTED_VERSION),
      changeNote: z.string().optional(),
    },
    async (a) => {
      try { return text({ outcome: "Staged", staged: await cs.stageChange(a) }); }
      catch (e) {
        if (e instanceof ChangeSetNotOpen) return text({ outcome: "Change Set Not Open", detail: e.message });
        if (e instanceof OutsideChangeSetSystem) return text({ outcome: "Outside Change Set System", detail: e.message });
        if (e instanceof VersionConflict) return conflict(e);
        throw e;
      }
    });

  mcp.tool("diff_change_set",
    "Show what a Change Set changes, before and after, across everything it touches: per element and definition, the typed delta with code implications (a draft against current state; a committed one against the versions it replaced, elements it healed included and marked cascaded), and every element in every System referencing a changed definition (impact). Read-only.",
    { id: z.string() },
    async (a) => {
      try { return text({ outcome: "Diffed", ...(await cs.diffChangeSet(a.id)) }); }
      catch (e) { return changeSetFailure(e); }
    });

  mcp.tool("preview_change_set",
    "Show a draft Change Set as it would land, without applying anything: the diff_change_set before/after and impact, plus whether commit_change_set would succeed now (wouldCommit) and every reason it would not — targets that moved (moved), writes the metamodel would refuse (rejected), contradictions it would introduce into the System (contradictions) — and the gaps it would open. A Change Set that is no longer a draft is shown as diff_change_set shows it. Read-only.",
    { id: z.string() },
    async (a) => {
      try { return text({ outcome: "Previewed", ...(await cs.previewChangeSet(a.id)) }); }
      catch (e) { return changeSetFailure(e); }
    });

  mcp.tool("commit_change_set",
    "Apply a draft Change Set as one unit: every staged change is written in one transaction (definitions, then elements, then deletions), each version tagged with the Change Set. Refused as a whole — the draft left as it was — when a target moved since it was staged (Baseline Moved, naming each), or when the merged result contradicts the metamodel or introduces a contradiction into the System (Rejected). The result carries warnings, e.g. when no git branch is registered for the Change Set.",
    { id: z.string() },
    async (a) => {
      try {
        const changeSet = await cs.commitChangeSet(a.id, { committedBy: BY });
        return text({ outcome: "Committed", changeSet, warnings: await cs.commitWarnings(a.id) });
      }
      catch (e) {
        if (e instanceof BaselineMoved) return text({ outcome: "Baseline Moved", moved: e.moved, detail: e.message });
        if (e instanceof ElementRejected) return text({ outcome: "Rejected", violations: e.violations });
        return changeSetFailure(e);
      }
    });

  mcp.tool("abandon_change_set",
    "Drop a draft Change Set and everything staged in it. The model is untouched; the Change Set stays on record as abandoned.",
    { id: z.string() },
    async (a) => {
      try { return text({ outcome: "Abandoned", changeSet: await cs.abandonChangeSet(a.id) }); }
      catch (e) { return changeSetFailure(e); }
    });

  mcp.tool("mark_change_set_implemented",
    "Record that the code for a committed Change Set has landed. When git branches are registered for the Change Set (link_change_set_branch), every one must have merged into its main branch (report_branch_merged) or the outcome is Unmerged Branches — pass force only for a merge the engine was never told about. revision defaults to the latest merge SHA.",
    { id: z.string(), revision: z.string().optional(), force: z.boolean().optional() },
    async (a) => {
      try { return text({ outcome: "Marked", changeSet: await cs.markChangeSetImplemented(a.id, a.revision, { force: a.force }) }); }
      catch (e) { return changeSetFailure(e); }
    });

  mcp.tool("link_change_set_branch",
    "Register a git branch that carries (part of) a draft or committed Change Set's code: repository (clone URL or host/org/repo), branch, optionally the Component it implements, the base SHA the branch started from, head SHA and PR URL. A Change Set may have branches in several repositories; once any is registered, the Change Set becomes implemented only when all have merged into main. Re-registering the same repository and branch updates it. A Change Set with no branch stays valid (an ephemeral design).",
    {
      changeSetId: z.string(), repository: z.string(), branch: z.string(), componentId: z.string().optional(),
      baseSha: z.string().optional(), headSha: z.string().optional(), prUrl: z.string().optional(),
    },
    async (a) => {
      try { return text({ outcome: "Linked", ref: await cs.linkChangeSetBranch(a) }); }
      catch (e) {
        if (e instanceof ChangeSetNotOpen) return text({ outcome: "Change Set Not Open", detail: e.message });
        if (e instanceof OutsideChangeSetSystem) return text({ outcome: "Outside Change Set System", detail: e.message });
        return changeSetFailure(e);
      }
    });

  mcp.tool("report_branch_merged",
    "Report that a registered branch merged into its repository's main branch (the same thing the git webhook does). Idempotent. Moves the Component's baseline to the merge SHA. When it was the last unmerged branch of a Change Set, the Change Set is finished: a draft is committed first, then marked implemented at the merge SHA. A refused commit leaves the merge recorded and says so (Commit Failed).",
    { repository: z.string(), branch: z.string(), mergeSha: z.string(), prUrl: z.string().optional(), changeSetId: z.string().optional() },
    async (a) => {
      try { return text({ outcome: "Reported", results: await cs.reportBranchMerged({ ...a, mergedBy: BY }) }); }
      catch (e) { return changeSetFailure(e); }
    });

  mcp.tool("set_component_baseline",
    "Anchor a Component's record to a main-branch revision it was verified against (e.g. after contour-reverse or contour-verify). Merged branches move it automatically.",
    { componentId: z.string(), repository: z.string(), revision: z.string(), branch: z.string().optional() },
    async (a) => { await cs.setComponentBaseline(a); return text({ outcome: "Set" }); });

  mcp.tool("list_component_baselines",
    "List the git baseline (repository, main branch, revision) of each Component of a System that has one.",
    { systemId: z.string() },
    async (a) => text({ outcome: "Listed", baselines: await cs.getComponentBaselines(a.systemId) }));

  mcp.tool("list_change_sets",
    "List a System's Change Sets, newest first — title, ticket, status, who opened it — and, for drafts, the targets they stage (an advisory that someone is already changing them). With elementIds, only those that touched (or, a draft, stage) any of these elements.",
    { systemId: z.string(), status: z.enum(["draft", "committed", "implemented", "abandoned"]).optional(), elementIds: z.array(z.string()).optional() },
    async (a) => text({ outcome: "Listed", items: await cs.listChangeSets(a.systemId, a.status, a.elementIds) }));

  return mcp;
}
