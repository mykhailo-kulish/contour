// Meanings — the Contour Modeler Editor (business view). A three-pane,
// form-based editor (tree · editor · inspector). The tree lists every Contour
// System as a collapsible node (no separate "open a model" picker); each
// expands to its Actors (with their Functions nested), Data Objects, Events,
// Requirements, Guardrails and Bundles. Name resolution, status and Check Model are
// scoped per System. Meanings stores and validates nothing itself — the top
// bar's "Check model" is Contour's authoritative verdict for the System in view.
import { useCallback, useMemo, useState, useEffect, useRef } from "react";
import { api, Rejected, modelerName, setModelerName } from "./api.js";
import { C } from "./theme.js";
import { useModel } from "./useModel.js";
import { issues, dataTouched } from "./model.js";
import { filterRows, normalize } from "./treeFilter.js";
import { appliesTo, attachOptions, heldBy, includeOptions, ownOf, reachOf, resolvedContents } from "./definitions.js";
import { buildUrl, parseUrl, writeUrl, selFromView } from "./url.js";
import { AssistantPanel, newChats } from "./components/AssistantPanel.jsx";
import { ProjectionSelect, ProjectionBanner, StartChangeSetDialog } from "./components/ChangeSetControls.jsx";
import { TopBar } from "./components/TopBar.jsx";
import { Tree } from "./components/Tree.jsx";
import { Inspector } from "./components/Inspector.jsx";
import { Editor } from "./components/Editor.jsx";

export function App() {
  // The Change Set every view is projected through (null = the current baseline). An open draft is
  // also the active Change Set: Save stages into it. Part of the shareable view (?cs=<id>).
  const [assistantOpen, setAssistantOpen] = useState(false); // the read-only assistant chat, over all but the tree
  const [assistantChats, setAssistantChats] = useState({}); // systemId -> its sessions and the one in view; gone on reload
  const firstChats = useRef(newChats()); // what a System shows before anything is kept for it
  const [openChangeSet, setOpenChangeSet] = useState(() => parseUrl()?.changeSet || null);
  const m = useModel(openChangeSet);
  const elements = m.elements;

  const [treeFilter, setTreeFilter] = useState("");  // the tree filter box text (Filter Model Tree); never stored or put in the URL
  const [sel, setSel] = useState(null);          // selected element id (incl. def pseudo-ids)
  const [open, setOpen] = useState({});          // expand state: key -> bool (sys:/actor:/comp:/grp:)
  const [groupBy, setGroupBy] = useState({});    // systemId -> "actor" | "component" (default actor)
  const [pane, setPane] = useState("form");      // center pane: "form" | "diagram" | "history" | "changes" (part of the shareable view)
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);   // transient "Link copied" feedback
  // Shareable View URL (requirement: Shareable View URL). The view parsed from
  // the address bar on load / Back-Forward, pending until elements load so it
  // can be revealed; and a guard so we only auto-apply it once.
  const pendingUrlRef = useRef(parseUrl());
  const pendingDefRef = useRef(null);            // a definition the URL names, opened once definitions load
  const urlAppliedRef = useRef(false);
  const restoringRef = useRef(false);            // true while applying a URL/Back-Forward view (don't reset pane)
  const prevSelRef = useRef(null);

  // How a System's Functions are nested in the tree — "By Actor" (default) or
  // "By Component". Chosen per System, persisted while the System stays open.
  const groupingOf = (systemId) => groupBy[systemId] || "actor";
  const setGrouping = (systemId, mode) => setGroupBy((g) => ({ ...g, [systemId]: mode }));

  // All systems, in listing order.
  const systems = useMemo(
    () => m.systemIds.map((id) => elements?.[id]).filter(Boolean),
    [m.systemIds, elements],
  );

  // Expand the first System once loaded, and select the view the URL asks for
  // (Shareable View URL) — or the first System if the URL names nothing valid.
  // Applied once, after elements load so the target can be revealed in the tree.
  useEffect(() => {
    if (!systems.length || urlAppliedRef.current) return;
    urlAppliedRef.current = true;
    const v = pendingUrlRef.current;
    if (v) {
      restoringRef.current = true;
      if (v.grouping === "component" && v.systemId) setGrouping(v.systemId, "component");
      if (v.pane) setPane(v.pane);
      setOpenChangeSet(v.changeSet || null);
      const target = selFromView(v);
      // Resolve to the nearest valid view: the asked element, else its System,
      // else the first System — never an error (requirement: degrade gracefully).
      if (target && allById[target]) { selectAndReveal(target, v.grouping); return; }
      if (v.systemId && allById[v.systemId]) { selectAndReveal(v.systemId, v.grouping); return; }
      // A definition link: definitions load just after the Systems' scopes, so wait for it below.
      if (v.defKind && target) pendingDefRef.current = target;
    }
    setOpen((o) => (Object.keys(o).length ? o : { ["sys:" + systems[0].id]: true }));
    setSel((s) => s || systems[0].id);
  }, [systems]);


  // Definition pseudo-elements for Requirements, Guardrails and Bundles (ids "req:", "gr:", "bn:" + the
  // definition id). A Requirement/Guardrail carries its home (systemId, or bundleId for a global Bundle's
  // member); a Bundle carries what it holds (requirements, guardrails) and includes (bundles).
  const defEl = (prefix, kind) => (d) => ({
    id: prefix + d.id, defId: d.id, name: d.name, kind, body: { description: d.description }, description: d.description || "",
    category: d.category || "", status: d.status || "active", version: d.version ?? 0,
    systemId: d.systemId || null, bundleId: d.bundleId || null, homeBundle: d.bundle || null, change: d.change || null,
    requirements: kind === "Bundle" ? d.requirements || [] : [], guardrails: kind === "Bundle" ? d.guardrails || [] : [],
    bundles: kind === "Bundle" ? d.bundles || [] : [],
  });
  const reqEls = useMemo(() => m.reqDefs.map(defEl("req:", "Requirement")), [m.reqDefs]);
  const grEls = useMemo(() => m.grDefs.map(defEl("gr:", "Guardrail")), [m.grDefs]);
  const bnEls = useMemo(() => m.bnDefs.map(defEl("bn:", "Bundle")), [m.bnDefs]);
  const isDefKind = (k) => k === "Requirement" || k === "Guardrail" || k === "Bundle";
  const DEF_PREFIX = { Requirement: "req", Guardrail: "gr", Bundle: "bn" };

  const allById = useMemo(() => {
    const map = { ...(elements || {}) };
    [...reqEls, ...grEls, ...bnEls].forEach((d) => { map[d.id] = d; });
    return map;
  }, [elements, reqEls, grEls, bnEls]);

  // Open a definition the URL asked for once the definitions have loaded (Shareable View URL).
  useEffect(() => {
    const target = pendingDefRef.current;
    if (target && allById[target]) { pendingDefRef.current = null; selectAndReveal(target); }
  }, [allById]);

  const current = sel ? allById[sel] : null;

  // ---- Shareable View URL (requirement: Shareable View URL) ----
  // Describe the current view for the address bar: the System + element in
  // view, the active grouping, and the center pane. Definitions carry no System
  // (they live under /d/<kind>/<id>).
  const currentView = useMemo(() => {
    if (!current) return null;
    if (isDefKind(current.kind)) {
      return { defKind: DEF_PREFIX[current.kind], defId: current.defId, pane, ...(openChangeSet ? { changeSet: openChangeSet } : {}) };
    }
    const systemId = current.systemId || (current.kind === "System" ? current.id : null);
    if (!systemId) return null;
    const grouping = groupBy[systemId] || "actor";
    const view = { systemId, elementId: current.id, grouping };
    // The pane only matters for an element that has a diagram — or, for any element, its History.
    if (current.id !== systemId || pane === "history" || pane === "changes" || pane === "details") view.pane = pane;
    if (openChangeSet) view.changeSet = openChangeSet;
    return view;
  }, [current, groupBy, pane, openChangeSet]);

  // Follow a link to another view (e.g. a version's Change Set): a new history entry, applied
  // the way Back/Forward applies one.
  const goTo = useCallback((view) => {
    window.history.pushState({ view }, "", buildUrl(view));
    window.dispatchEvent(new PopStateEvent("popstate", { state: { view } }));
  }, []);

  // Keep the address bar in step with the view, in place (no reload). A plain
  // selection/grouping/pane change replaces history; the Back button is handled
  // by the popstate listener below.
  useEffect(() => {
    if (!urlAppliedRef.current) return; // don't fight the initial URL before it's applied
    writeUrl(currentView, { push: false });
  }, [currentView]);

  // Back/Forward: re-read the URL and restore that view.
  useEffect(() => {
    const onPop = () => {
      const v = parseUrl();
      if (v) {
        // Only a change of selection consumes the "restoring" guard; a view of the element already
        // open (e.g. a System's History → its Changes tab) must not leave it set.
        restoringRef.current = selFromView(v) !== prevSelRef.current;
        if (v.grouping === "component" && v.systemId) setGrouping(v.systemId, "component");
        setPane(v.pane || "form");
        setOpenChangeSet(v.changeSet || null);
        const target = selFromView(v);
        if (target && allById[target]) { selectAndReveal(target, v.grouping); return; }
        if (v.systemId && allById[v.systemId]) { selectAndReveal(v.systemId, v.grouping); return; }
      }
      setSel(null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [allById]);

  // Reset the center pane to the Form when the Modeler opens a different element
  // (the old per-element behaviour), unless we are restoring a view from the URL
  // (where the pane is part of what the link asked for).
  useEffect(() => {
    if (sel === prevSelRef.current) return;
    prevSelRef.current = sel;
    if (restoringRef.current) { restoringRef.current = false; return; }
    setPane("form");
  }, [sel]);

  // Elements of one System, keyed by id (the scope for the editor/inspector).
  const scopeOf = (systemId) => {
    const out = {};
    Object.values(elements || {}).forEach((el) => { if (el.systemId === systemId) out[el.id] = el; });
    return out;
  };
  const byKindIn = (systemId) => {
    const g = { System: [], Actor: [], Component: [], Function: [], DataObject: [], Event: [], Requirement: [], Guardrail: [] };
    Object.values(scopeOf(systemId)).forEach((el) => { (g[el.kind] || (g[el.kind] = [])).push(el); });
    return g;
  };

  function actorNameFor(el) {
    if (!el || el.kind !== "Function") return null;
    const actor = Object.values(scopeOf(el.systemId)).find((a) => a.kind === "Actor" && (a.uses || []).includes(el.name));
    return actor ? actor.name : null;
  }
  const statusOf = (el) => m.status({ ...el, actorName: actorNameFor(el) });

  // ---- tree rows (nested, progressively disclosed) ----
  // Each expandable row has a chevron (toggles) and a label (selects + opens).
  // System → Actors (+ their Functions) + four group nodes (always present,
  // with counts): Data Objects, Events, Requirements, Guardrails. Indentation
  // follows the template: 4 + level*14, add rows at +28.
  // While a filter is on, every branch is built open (so matches inside collapsed branches are found)
  // without writing `open`: clearing the filter returns the tree exactly as the Modeler left it.
  const filtering = normalize(treeFilter) !== "";
  const isOpen = (key) => filtering || !!open[key];
  const ind = (level) => 4 + level * 14;

  const rows = [];
  let unopenedSystems = 0;
  systems.forEach((sys) => {
    const sysKey = "sys:" + sys.id;
    // A System whose scope was never loaded has nothing to search inside: it is matched by its name only.
    const loaded = Object.keys(scopeOf(sys.id)).length > 0;
    if (filtering && !loaded) unopenedSystems += 1;
    const sysOpen = filtering ? loaded : isOpen(sysKey);
    const bk = byKindIn(sys.id);

    const branch = [];
    if (sysOpen) {
      const grouping = groupingOf(sys.id);
      // Grouping selector: a two-tab row choosing how this System's Functions
      // nest — "By Actor" (default) or "By Component". Both are drawn from the
      // same light scope, so switching needs no fetch.
      branch.push({
        isTabs: true,
        indent: ind(1),
        toggleKey: sysKey + ":tabs",
        value: grouping,
        tabs: [
          { key: "actor", label: "By Actor" },
          { key: "component", label: "By Component" },
        ],
        onPick: (mode) => setGrouping(sys.id, mode),
      });

      if (grouping === "actor") {
        // Actors (each expands to its used Functions).
        (bk.Actor || []).forEach((actor) => {
          const aKey = "actor:" + actor.id;
          const aOpen = isOpen(aKey);
          branch.push({ level: "actor", id: actor.id, label: actor.name, indent: ind(1), expandable: true, expanded: aOpen, selectOpens: true, toggleKey: aKey, chevLabel: `Show or hide the Functions ${actor.name} uses` });
          if (aOpen) {
            (actor.uses || []).forEach((fname) => {
              const fn = (bk.Function || []).find((f) => f.name === fname);
              if (fn) branch.push({ level: "leaf", id: fn.id, label: fn.name, indent: ind(2) });
            });
            branch.push({ isAdd: true, label: "Function", indent: ind(2) + 28, toggleKey: aKey + ":add", pick: () => onNewFunction(actor) });
          }
        });
        branch.push({ isAdd: true, label: "Actor", indent: ind(1) + 28, toggleKey: sysKey + ":addActor", pick: () => createElement("Actor", sys.id) });
      } else {
        // Components (each expands to the Functions it performs).
        (bk.Component || []).forEach((comp) => {
          const cKey = "comp:" + comp.id;
          const cOpen = isOpen(cKey);
          branch.push({ level: "component", id: comp.id, label: comp.name, indent: ind(1), expandable: true, expanded: cOpen, selectOpens: true, toggleKey: cKey, chevLabel: `Show or hide the Functions ${comp.name} performs` });
          if (cOpen) {
            (comp.performs || []).forEach((fname) => {
              const fn = (bk.Function || []).find((f) => f.name === fname);
              if (fn) branch.push({ level: "leaf", id: fn.id, label: fn.name, indent: ind(2) });
            });
          }
        });
        branch.push({ isAdd: true, label: "Component", indent: ind(1) + 28, toggleKey: sysKey + ":addComponent", pick: () => createElement("Component", sys.id) });
      }
      const refNames = (field) => {
        const s = new Set();
        Object.values(scopeOf(sys.id)).forEach((el) => (el[field] || []).forEach((n) => s.add(n)));
        return s;
      };
      // A deprecated definition or Bundle is labelled, in muted text, so it reads as retired.
      const leaf = (el) => ({ level: "leaf", id: el.id, label: el.status === "deprecated" ? `${el.name} (deprecated)` : el.name, indent: ind(2), ...(el.status === "deprecated" ? { muted: true } : {}) });
      const group = (label, kind, members, addLabel, onAdd, globals = [], total = members.length) => {
        const gKey = "grp:" + sys.id + ":" + kind;
        const gOpen = isOpen(gKey);
        branch.push({ level: "group", label, indent: ind(1), count: String(total), muted: true, expandable: true, expanded: gOpen, labelToggles: true, toggleKey: gKey, chevLabel: `Show or hide ${label}` });
        if (gOpen) {
          members.forEach((el) => branch.push(leaf(el)));
          branch.push({ isAdd: true, label: addLabel, indent: ind(2) + 28, toggleKey: gKey + ":add", pick: onAdd });
          if (globals.length) {
            branch.push({ isNote: true, label: "Global", sub: "Shared library · read-only here", indent: ind(2), toggleKey: gKey + ":global" });
            globals.forEach((el) => branch.push(leaf(el)));
          }
        }
      };
      const reqRef = refNames("requirements");
      const grRef = refNames("guardrails");
      const bnRef = refNames("bundles");
      // A System's own definitions, referenced or not (Open Model reads them all); a name referenced but
      // not loaded under this System still shows, so nothing an element names is hidden.
      const ownDefs = (els, ref) => els.filter((d) => !d.bundleId && (d.systemId === sys.id || (!d.systemId && ref.has(d.name))));
      // Its own Bundles, then the global ones its elements or Bundles reference (read-only, shared library).
      const ownBundles = bnEls.filter((b) => b.systemId === sys.id);
      const usedGlobal = new Set(bnRef);
      ownBundles.forEach((b) => (b.bundles || []).forEach((n) => usedGlobal.add(n)));
      const globalBundles = bnEls.filter((b) => b.systemId == null && usedGlobal.has(b.name));
      const sortByName = (xs) => [...xs].sort((a, b) => a.name.localeCompare(b.name));
      group("Data Objects", "DataObject", bk.DataObject || [], "Data Object", () => createElement("DataObject", sys.id));
      group("Events", "Event", bk.Event || [], "Event", () => createElement("Event", sys.id));
      group("Requirements", "Requirement", sortByName(ownDefs(reqEls, reqRef)), "Requirement", () => createDefinition("Requirement", null, sys.id));
      group("Guardrails", "Guardrail", sortByName(ownDefs(grEls, grRef)), "Guardrail", () => createDefinition("Guardrail", null, sys.id));
      group("Bundles", "Bundle", sortByName(ownBundles), "Bundle", () => createDefinition("Bundle", null, sys.id),
        sortByName(globalBundles), globalBundles.length + ownBundles.length);
    }

    rows.push({ level: "system", id: sys.id, label: sys.name, indent: ind(0), expandable: true, expanded: sysOpen, selectOpens: true, toggleKey: sysKey, chevLabel: `Show or hide ${sys.name}` });
    branch.forEach((r) => rows.push(r));
  });

  // ---- the System currently in view (drives top bar + inspector scope) ----
  const currentSystemId = current ? (current.systemId || (current.kind === "System" ? current.id : null)) : (systems[0]?.id ?? null);

  // Full records are loaded only for what the editor/inspector show, never for
  // the tree (the tree draws from the light scope and shows no status). Nothing
  // is hydrated eagerly on opening a System: records load on element open, for
  // the opened element and the bounded cross-reference set its inspector needs.
  const { refetchElement, hydrateCrossRefs, hydrateFunctionTargets, hydrateKindOf } = m;
  // On select: load the selected element's full record, then its cross-reference
  // set (Actor's used Functions; a Data Object's/Event's touching Functions) in
  // one batch call, so the inspector's checks run on open.
  useEffect(() => {
    if (!current || !current.systemId) return;
    if (isDefKind(current.kind)) return;
    refetchElement(current.id);
    hydrateCrossRefs(current);
  }, [current?.id, current?.systemId, current?.kind, refetchElement, hydrateCrossRefs]);
  // A Function's calls/uses dropdowns and outcome mapping reach other Systems'
  // Interfaces/Functions — hydrate just this Function's step targets in one batch
  // call when it is opened, not every element of every System.
  useEffect(() => { if (current && current.kind === "Function") hydrateFunctionTargets(current); }, [current?.id, current?.kind, hydrateFunctionTargets]);
  // The light scope carries no `exposes` (Interface) nor outcomes (Function), so
  // hydrate the System's Interfaces when a Function is opened (so its "Exposed
  // by" panel is accurate) and the System's Functions when an Interface is
  // opened (so its exposes editor can offer each Function's real outcomes).
  useEffect(() => {
    if (!current || !current.systemId) return;
    if (current.kind === "Function") hydrateKindOf(current.systemId, ["Interface"]);
    else if (current.kind === "Interface") hydrateKindOf(current.systemId, ["Function", "DataObject", "Component"]);
  }, [current?.id, current?.systemId, current?.kind, hydrateKindOf]);

  // ---- breadcrumbs ----
  const crumbs = [];
  if (currentSystemId && elements?.[currentSystemId]) {
    const sysEl = elements[currentSystemId];
    crumbs.push({ label: sysEl.name, pick: () => selectAndReveal(sysEl.id), active: current?.id === sysEl.id });
    if (current && current.kind === "Function") {
      const scope = scopeOf(currentSystemId);
      if (groupingOf(currentSystemId) === "component") {
        const comp = Object.values(scope).find((c) => c.kind === "Component" && (c.performs || []).includes(current.name));
        if (comp) crumbs.push({ label: comp.name, pick: () => selectAndReveal(comp.id), active: false });
      } else {
        const actor = Object.values(scope).find((a) => a.kind === "Actor" && (a.uses || []).includes(current.name));
        if (actor) crumbs.push({ label: actor.name, pick: () => selectAndReveal(actor.id), active: false });
      }
    }
    if (current && current.id !== sysEl.id) {
      crumbs.push({ label: current.name, pick: () => selectAndReveal(current.id), active: true });
    }
  }

  // ---- inspector (local issues + refs) ----
  const inspector = useMemo(() => {
    if (!current) return { wrong: [], gaps: [], refs: [], refsTitle: "" };
    const sysId = current.systemId;
    const scope = scopeOf(sysId);
    let wrong;
    let gaps;
    if (current.kind === "Actor") {
      wrong = [];
      gaps = [];
      (current.uses || []).forEach((fname) => {
        const fn = Object.values(scope).find((f) => f.kind === "Function" && f.name === fname);
        if (!fn) { gaps.push(`Function “${fname}” is not defined yet.`); return; }
        const x = issues({ ...fn, actorName: current.name }, m.world, m.defs);
        x.g.forEach((t) => gaps.push(fn.name + ": " + t));
        x.c.forEach((t) => wrong.push(fn.name + ": " + t));
      });
    } else {
      const x = issues({ ...current, actorName: actorNameFor(current) }, m.world, m.defs);
      wrong = x.c;
      gaps = x.g;
    }
    const refs = [];
    let refsTitle = "";
    const open = (id) => () => selectAndReveal(id);
    if (current.kind === "Function") {
      refsTitle = "USED BY";
      const actor = Object.values(scope).find((a) => a.kind === "Actor" && (a.uses || []).includes(current.name));
      if (actor) refs.push({ label: actor.name, pick: open(actor.id) });
    } else if (current.kind === "DataObject" || current.kind === "Event") {
      refsTitle = "USED BY FUNCTIONS";
      Object.values(scope).filter((f) => f.kind === "Function").forEach((fn) => {
        const touches = current.kind === "DataObject"
          ? dataTouched(fn.steps, fn.alts).includes(current.name)
          : [...(fn.steps || []), ...flatEffects(fn.alts)].some((s) => (s.verb === "produces" || s.verb === "consumes") && s.target === current.name);
        if (touches) refs.push({ label: fn.name, pick: open(fn.id) });
      });
    } else if (isDefKind(current.kind)) {
      // APPLIES TO: every element that names it, every element that reaches it through a Bundle
      // ("via <Bundle>"), and the Bundles that hold or include it. A global definition is looked up
      // across every System; a System's own within that System.
      refsTitle = "APPLIES TO";
      const sysScope = current.systemId ? Object.values(scopeOf(current.systemId)) : Object.values(elements || {});
      const reach = current.systemId ? reachOf(m.bnDefs, current.systemId) : m.bnDefs;
      const a = appliesTo(current.kind, current.name, sysScope, reach);
      a.elements.forEach((r) => refs.push({ label: r.via ? `${r.name} — via ${r.via}` : r.name, pick: open(r.id) }));
      a.bundles.forEach((n) => {
        const b = bnEls.find((x) => x.name === n && (x.systemId === current.systemId || x.systemId == null));
        refs.push({ label: `Bundle ${n}`, pick: b ? open(b.id) : () => {} });
      });
    }
    return { wrong, gaps, refs, refsTitle };
  }, [current, elements, m.world, m.defs, m.bnDefs, bnEls]);

  // ---- actions ----
  async function createElement(kind, systemId) {
    const name = window.prompt(`Name for the new ${kind === "DataObject" ? "Data Object" : kind}:`);
    if (!name) return;
    try {
      setSaving(true);
      const res = await m.place({ element: { name, elementType: kind, systemId }, record: {}, relationships: [] });
      await m.reload();
      if (res?.element?.id) setSel(res.element.id);
    } catch (e) {
      if (e instanceof Rejected) m.setError("Rejected by Contour: " + e.violations.join("; "));
      else m.setError(String(e.message || e));
    } finally {
      setSaving(false);
    }
  }

  // Create a new Requirement, Guardrail or Bundle. Returns the created name so a caller editing an
  // element can attach it to its *local* buffer (persisted only when Save is pressed) — nothing in the
  // Element view is stored until then (requirement: "Nothing is saved until Save button is pressed").
  // When there is no element being edited (attachTo omitted), the new definition is simply selected.
  // Its home is the System being worked in: the element it attaches to, else the tree branch, else the selection.
  function selectedSystemId() {
    const e = allById[sel];
    return e ? (e.systemId || (e.kind === "System" ? e.id : null)) : null;
  }
  async function createDefinition(kind, attachTo, homeSystemId) {
    const sysId = (attachTo && (attachTo.systemId || (attachTo.kind === "System" ? attachTo.id : null))) || homeSystemId || selectedSystemId();
    if (!sysId) { m.setError(`Open a System first: a new ${kind} belongs to the System it is created in.`); return null; }
    const name = window.prompt(`Name for the new ${kind}:`);
    if (!name || !name.trim()) return null;
    const ask = kind === "Requirement" ? "What must be true of anything that refers to it?"
      : kind === "Guardrail" ? "What boundary must anything that refers to it stay inside?" : "What are these rules for, together? (optional)";
    const description = window.prompt(ask) || "";
    if (kind !== "Bundle" && !description.trim()) { m.setError(`A ${kind} needs a description; nothing was created.`); return null; }
    ensureName();
    const id = crypto.randomUUID();
    try {
      setSaving(true);
      const fields = { name: name.trim(), description: description.trim(), expectedVersion: 0 };
      if (kind === "Requirement") await m.defineReq(id, fields, sysId);
      else if (kind === "Guardrail") await m.defineGr(id, fields, sysId);
      else await m.defineBundle(id, { ...fields, requirements: [], guardrails: [], bundles: [] }, sysId);
      if (!attachTo) setSel(`${DEF_PREFIX[kind]}:${id}`);
      return name.trim();
    } catch { /* surfaced by useModel */ return null; } finally {
      setSaving(false);
    }
  }

  async function saveElementPayload(el, extra) {
    const body = { ...el.body, ...extra };
    const payload = { element: { id: el.id, name: el.name, elementType: el.kind, systemId: el.kind === "System" ? null : el.systemId }, record: body, relationships: [] };
    await m.save(payload);
  }

  // Console Writes Name Their Modeler: ask once for the self-declared name before the first write.
  function ensureName() {
    if (modelerName()) return;
    const n = window.prompt("Your name — shown on the changes you make (until sign-in exists, it is not verified):");
    if (n && n.trim()) setModelerName(n.trim());
  }

  async function onSave(payload) {
    ensureName();
    setSaving(true);
    try { const id = await m.save(payload); if (id) setSel(id); } catch { /* surfaced */ } finally { setSaving(false); }
  }

  // Save a definition being edited: Define Requirement or Guardrail / Define Bundle, with the version it
  // was opened at. Returns false when refused, so the editor keeps the Modeler's edits as unsaved.
  async function onDefine(buf) {
    ensureName();
    if (buf && buf.__newDef) { return await createDefinition(buf.__newDef, buf.attachTo); }
    setSaving(true);
    try {
      const fields = {
        name: buf.name, description: buf.description || "", category: (buf.category || "").trim() || null,
        status: buf.status || "active", expectedVersion: buf.version ?? 0,
      };
      if (buf.kind === "Requirement") await m.defineReq(buf.defId, fields, buf.systemId);
      else if (buf.kind === "Guardrail") await m.defineGr(buf.defId, fields, buf.systemId);
      else await m.defineBundle(buf.defId, { ...fields, requirements: buf.requirements || [], guardrails: buf.guardrails || [], bundles: buf.bundles || [] }, buf.systemId);
      return true;
    } catch { /* surfaced */ return false; } finally { setSaving(false); }
  }

  // Delete Definition: a System's own Requirement, Guardrail or Bundle, after confirmation. Its history is
  // kept by the core. While a Change Set is active, the deletion is staged and lands when it commits.
  async function onDelete(buf) {
    const inDraft = draft ? ` in the Change Set “${m.projection.title}”` : "";
    if (!window.confirm(`Delete the ${buf.kind} “${buf.name}”${inDraft}? Its history is kept. It can't be deleted while an element or a Bundle still refers to it.`)) return;
    ensureName();
    setSaving(true);
    try {
      const outcome = await m.deleteDefinition(buf.kind, { id: buf.defId, name: buf.name, systemId: buf.systemId, version: buf.version });
      if (outcome !== "Staged" && buf.systemId) setSel(buf.systemId);
    } catch { /* surfaced */ } finally { setSaving(false); }
  }

  // Open a definition by kind and name, as seen from the element in view: the System's own, else a
  // global Bundle (or a global Bundle's member).
  function openDef(kind, name) {
    const pool = kind === "Requirement" ? reqEls : kind === "Guardrail" ? grEls : bnEls;
    const sysId = current ? (current.systemId || (current.kind === "System" ? current.id : null)) : null;
    const hit = pool.find((d) => d.name === name && d.systemId === sysId) || pool.find((d) => d.name === name && !d.systemId);
    if (hit) selectAndReveal(hit.id);
    else m.setError(`${kind} “${name}” is not defined in this System.`);
  }

  async function onNewFunction(actor) {
    const name = window.prompt("Name for the new Function:");
    if (!name) return;
    try {
      setSaving(true);
      const res = await m.place({ element: { name, elementType: "Function", systemId: actor.systemId }, record: {}, relationships: [] });
      await saveElementPayload(actor, { uses: [...(actor.uses || []), name] });
      await m.reload();
      if (res?.element?.id) setSel(res.element.id);
    } catch (e) {
      if (e instanceof Rejected) m.setError("Rejected by Contour: " + e.violations.join("; "));
      else m.setError(String(e.message || e));
    } finally { setSaving(false); }
  }

  async function createSystem() {
    const name = window.prompt("Name for the new System:");
    if (!name) return;
    try {
      const res = await api.place({ element: { name, elementType: "System", systemId: null }, record: {}, relationships: [] });
      await m.reload();
      if (res?.element?.id) { setExpanded((e) => ({ ...e, [res.element.id]: true })); setSel(res.element.id); }
    } catch (e) {
      if (e instanceof Rejected) m.setError("Rejected by Contour: " + e.violations.join("; "));
      else m.setError(String(e.message || e));
    }
  }

  const toggle = (key, forceOpen = false) => setOpen((o) => ({ ...o, [key]: forceOpen ? true : !o[key] }));

  // Copy a link to the current view to the clipboard (Shareable View URL). The
  // address bar already reflects the view; this is the convenience affordance.
  async function copyViewLink() {
    const href = window.location.href;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(href);
      else {
        const ta = document.createElement("textarea");
        ta.value = href; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard blocked; the address bar still holds the link */ }
  }

  // Select an element and make sure its branch is open, so a jump from a
  // breadcrumb, a reference chip or the inspector reveals it in the tree.
  function selectAndReveal(id, groupingOverride) {
    setSel(id);
    const el = allById[id];
    if (!el) return;
    const groupingFor = (sysId) => groupingOverride || groupingOf(sysId);
    const next = {};
    if (el.kind === "System") { next["sys:" + el.id] = true; }
    else if (el.systemId) {
      next["sys:" + el.systemId] = true;
      if (el.kind === "Function") {
        const scope = scopeOf(el.systemId);
        if (groupingFor(el.systemId) === "component") {
          const comp = Object.values(scope).find((c) => c.kind === "Component" && (c.performs || []).includes(el.name));
          if (comp) next["comp:" + comp.id] = true;
        } else {
          const actor = Object.values(scope).find((a) => a.kind === "Actor" && (a.uses || []).includes(el.name));
          if (actor) next["actor:" + actor.id] = true;
        }
      } else if (el.kind === "Actor") {
        next["actor:" + el.id] = true;
      } else if (el.kind === "Component") {
        next["comp:" + el.id] = true;
      } else if (el.kind === "DataObject" || el.kind === "Event" || isDefKind(el.kind)) {
        next["grp:" + el.systemId + ":" + el.kind] = true;
      }
    } else if (isDefKind(el.kind)) {
      // A global definition opened from a ref: reveal it under the Systems that use it.
      const field = el.kind === "Requirement" ? "requirements" : el.kind === "Guardrail" ? "guardrails" : "bundles";
      Object.values(elements || {}).forEach((e) => {
        if ((e[field] || []).includes(el.name) && e.systemId) {
          next["sys:" + e.systemId] = true;
          next["grp:" + e.systemId + ":" + el.kind] = true;
        }
      });
    }
    if (Object.keys(next).length) setOpen((o) => ({ ...o, ...next }));
  }

  // ---- render ----
  const counts = currentSystemId
    ? (() => { const bk = byKindIn(currentSystemId); return { actors: bk.Actor.length, functions: bk.Function.length, data: bk.DataObject.length, events: bk.Event.length }; })()
    : { actors: 0, functions: 0, data: 0, events: 0 };

  // What an element of the System in view may attach: its System's own active definitions, and the
  // active Bundles the System reaches (Bundle Pickers Offer Only What Is In Reach).
  const reqOptions = attachOptions(ownOf(m.reqDefs, currentSystemId));
  const grOptions = attachOptions(ownOf(m.grDefs, currentSystemId));
  const bnOptions = attachOptions(reachOf(m.bnDefs, currentSystemId));
  const deprecatedNames = useMemo(() => new Set(
    [...m.reqDefs, ...m.grDefs, ...m.bnDefs].filter((d) => d.status === "deprecated" && (d.systemId === currentSystemId || !d.systemId)).map((d) => d.name),
  ), [m.reqDefs, m.grDefs, m.bnDefs, currentSystemId]);

  const check = currentSystemId ? m.check[currentSystemId] : null;
  const systemNameById = useMemo(() => {
    const map = {};
    systems.forEach((s) => { map[s.id] = s.name; });
    return map;
  }, [systems]);

  // The definition editor's context for the definition in view: categories in use, its home, the
  // Bundles holding it, and — for a Bundle — what its pickers offer and its resolved contents.
  // A global Bundle and a global Bundle's members are the shared library's: read-only here.
  const globalDef = !!(current && isDefKind(current.kind) && (!current.systemId || current.bundleId));
  const defContext = useMemo(() => {
    if (!current || !isDefKind(current.kind)) return null;
    const sysId = current.systemId;
    const reach = sysId ? reachOf(m.bnDefs, sysId) : m.bnDefs.filter((b) => !b.systemId);
    const categories = [...new Set([...m.reqDefs, ...m.grDefs, ...m.bnDefs]
      .filter((d) => d.category && (d.systemId === sysId || !d.systemId)).map((d) => d.category))].sort();
    const homeLabel = current.bundleId ? `global Bundle ${current.homeBundle || ""}`.trim()
      : sysId ? (systemNameById[sysId] || "this System") : "the shared library (global)";
    const ctx = {
      categories, homeLabel,
      partOf: heldBy(current.kind, current.name, reach),
      canDelete: !globalDef && current.change !== "removed",
      resolved: (b) => resolvedContents(b, reach.map((x) => (x.name === current.name ? { ...x, ...b } : x))),
    };
    if (current.kind === "Bundle") {
      ctx.reqOptions = attachOptions(ownOf(m.reqDefs, sysId));
      ctx.grOptions = attachOptions(ownOf(m.grDefs, sysId));
      ctx.bnOptions = (b) => includeOptions(b, reach);
    }
    return ctx;
  }, [current, m.reqDefs, m.grDefs, m.bnDefs, globalDef, systemNameById]);

  // ---- Change Set projection (the selection every view reads through) ----
  const draft = !!(m.projection && m.projection.status === "draft");
  const projectionReadOnly = !!(m.projection && m.projection.status !== "draft");
  const draftHere = draft && m.projection.systemId === currentSystemId; // a Change Set changes one System
  const [startDialog, setStartDialog] = useState(null); // { payload, systemId } while "Start a new Change Set" is open
  const [projBusy, setProjBusy] = useState(false);
  const [csList, setCsList] = useState([]);            // the System's open drafts and committed Change Sets
  const [csListKey, setCsListKey] = useState(0);       // bumped after a start / commit / revert
  useEffect(() => {
    if (!currentSystemId) { setCsList([]); return; }
    let live = true;
    api.changeSets(currentSystemId).then((xs) => { if (live) setCsList(xs.map((x) => x.changeSet)); }).catch(() => {});
    return () => { live = false; };
  }, [currentSystemId, csListKey, m.projection?.staged]);
  // Tree rows carry the selected Change Set's mark (+ / − / ~) for each element it touched.
  const markedRows = useMemo(() => rows.map((r) => {
    const ch = r.id != null && allById[r.id]?.change;
    return ch ? { ...r, change: ch } : r;
  }), [rows, allById]);
  // Filter Model Tree: narrow what is drawn; selection and expand state are untouched.
  const filtered = useMemo(() => filterRows(markedRows, treeFilter), [markedRows, treeFilter]);
  const filterInfo = !filtered.active || filtered.matches === 0 ? "" :
    `${filtered.matches} match${filtered.matches === 1 ? "" : "es"}` +
    (unopenedSystems ? ` · ${unopenedSystems} System${unopenedSystems === 1 ? "" : "s"} not opened, matched by name only` : "");

  // What the assistant's scope can be picked from: the elements of every System.
  const assistantElements = useMemo(
    () => Object.values(elements || {}).filter((el) => el.systemId && el.kind !== "System" && el.change !== "removed"),
    [elements],
  );
  const assistantRule = current && isDefKind(current.kind) ? {
    kind: current.kind, name: current.name,
    ids: appliesTo(current.kind, current.name, Object.values(scopeOf(currentSystemId)), reachOf(m.bnDefs, currentSystemId)).elements.map((r) => r.id),
  } : null;

  return (
    <div style={{ minHeight: "100vh", background: C.bg, color: C.text, display: "flex", flexDirection: "column" }}>
      <TopBar
        crumbs={crumbs.length ? crumbs : [{ label: "Meanings", pick: () => {}, active: true }]}
        projectionControl={currentSystemId ? (
          <ProjectionSelect
            changeSets={csList}
            value={openChangeSet && (!m.projection || m.projection.systemId === currentSystemId) ? openChangeSet : ""}
            onChange={(id) => setOpenChangeSet(id || null)}
          />
        ) : null}
        onAssistant={currentSystemId ? () => setAssistantOpen((v) => !v) : undefined}
        assistantOpen={assistantOpen}
        onCheck={() => m.runCheck(currentSystemId)}
        onCopyLink={copyViewLink}
        copied={copied}
        saved={check ? `Checked: ${check.contradictions?.length || 0} contradiction(s), ${check.gaps?.length || 0} gap(s)` : "Validated by Contour on save"}
      />

      {(m.projection || m.projectionMissing) && (
        <ProjectionBanner
          projection={m.projection}
          missing={m.projectionMissing}
          busy={projBusy}
          onCommit={async () => {
            setProjBusy(true);
            const ok = await m.commitProjection();
            setProjBusy(false);
            if (ok) { setOpenChangeSet(null); setCsListKey((k) => k + 1); }
          }}
          onRevert={async () => {
            if (!window.confirm(`Revert “${m.projection.title}”? The Change Set and every change staged in it are deleted. This cannot be undone.`)) return;
            setProjBusy(true);
            const ok = await m.revertProjection();
            setProjBusy(false);
            if (ok) { setOpenChangeSet(null); setCsListKey((k) => k + 1); }
          }}
          onLeave={() => setOpenChangeSet(null)}
        />
      )}

      {startDialog && (
        <StartChangeSetDialog
          onCancel={() => setStartDialog(null)}
          onStart={async ({ title, ticket, name }) => {
            setModelerName(name);
            try {
              const id = await m.startChangeSet({ systemId: startDialog.systemId, title, ticket, first: startDialog.payload || undefined });
              setStartDialog(null);
              setOpenChangeSet(id);
              setCsListKey((k) => k + 1);
            } catch { /* surfaced by useModel */ }
          }}
        />
      )}

      {m.error && (
        <div style={{ background: C.redBg, color: C.red, padding: "10px 24px", fontSize: 14, display: "flex", justifyContent: "space-between" }}>
          <span>{m.error}</span>
          <button onClick={() => m.setError(null)} style={{ background: "transparent", border: 0, color: C.red, cursor: "pointer" }}>✕</button>
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", flex: 1, alignItems: "stretch" }}>
        <Tree
          rows={filtered.rows}
          selected={current?.id}
          onSelect={setSel}
          onToggle={toggle}
          filter={{ value: treeFilter, onChange: setTreeFilter, info: filterInfo }}
          footer={filtering ? null :
            <button onClick={createSystem}
              style={{ textAlign: "left", background: "transparent", border: 0, color: C.accent, textTransform: "uppercase", letterSpacing: "0.4px", fontWeight: 500, borderRadius: 4, padding: "0 10px", minHeight: 36, fontSize: 13, cursor: "pointer" }}>
              + New System
            </button>
          }
        />

        {/* Everything right of the tree: the assistant lies over it, so it is set aside while open. */}
        <div style={{ flex: "1 1 480px", minWidth: 0, display: "flex", position: "relative" }}>
          <div inert={assistantOpen && !!currentSystemId} style={{ flex: 1, minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "stretch" }}>
            {!elements && <div style={{ flex: 1, padding: 32, color: C.textDim }}>Loading models…</div>}

            {elements && current && (
              <Editor
                key={current.id}
                element={current}
                world={m.world}
                elementsById={current.systemId ? scopeOf(current.systemId) : {}}
                counts={counts}
                reqOptions={reqOptions}
                grOptions={grOptions}
                bnOptions={bnOptions}
                deprecated={deprecatedNames}
                defContext={defContext}
                onDelete={onDelete}
                onOpenDef={openDef}
                status={statusOf}
                onOpen={selectAndReveal}
                onSave={onSave}
                onDefine={onDefine}
                onNewFunction={onNewFunction}
                saving={saving}
                componentOfFunction={m.componentOfFunction}
                systemNameById={systemNameById}
                view={pane}
                onView={setPane}
                readOnly={projectionReadOnly || current.change === "removed" || (draft && !draftHere) || globalDef}
                readOnlyReason={current.change === "removed"
                  ? "This element is removed in the selected Change Set — shown as it last was; read-only."
                  : globalDef ? "This belongs to the shared library (a global Bundle), not to this System; it is read-only here."
                  : projectionReadOnly ? `Read-only: viewing the committed Change Set “${m.projection.title}” over the current baseline. Choose Baseline to edit.`
                  : draft && !draftHere ? `The open Change Set “${m.projection.title}” belongs to another System; go back to the baseline to edit this one.` : ""}
                draftTitle={draft ? m.projection.title : null}
                onStartChangeSet={currentSystemId && !draft ? (payload) => setStartDialog({ payload, systemId: currentSystemId }) : undefined}
                openChangeSet={openChangeSet}
                onOpenChangeSet={setOpenChangeSet}
                onGoTo={goTo}
                homeStamp={elements}
                onOpenSystem={selectAndReveal}
                onAssistant={() => setAssistantOpen(true)}
              />
            )}

            {elements && !current && systems.length === 0 && (
              <div style={{ flex: 1, padding: 32, color: C.textDim }}>
                No Systems yet. Create one with “+ New System” in the tree.
              </div>
            )}

            {elements && current && !(current.kind === "System" && pane === "form") && (
              <Inspector wrong={inspector.wrong} gaps={inspector.gaps} refs={inspector.refs} refsTitle={inspector.refsTitle} elementId={current.id} />
            )}
          </div>

          {elements && assistantOpen && currentSystemId && (
            <AssistantPanel
              key={`assistant:${currentSystemId}`}
              systemId={currentSystemId}
              opened={current && current.id !== currentSystemId && !isDefKind(current.kind) && current.change !== "removed" ? { id: current.id, name: current.name, kind: current.kind } : null}
              rule={assistantRule}
              changeSet={m.projection && openChangeSet && m.projection.systemId === currentSystemId ? { id: openChangeSet, title: m.projection.title } : null}
              elements={assistantElements}
              systems={systems}
              chats={assistantChats[currentSystemId] || firstChats.current}
              onChats={(next) => setAssistantChats((all) => ({ ...all, [currentSystemId]: next(all[currentSystemId] || firstChats.current) }))}
              onOpenElement={selectAndReveal}
              onClose={() => setAssistantOpen(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function flatEffects(alts) {
  const out = [];
  (alts || []).forEach((a) => (a.effects || []).forEach((e) => out.push(e)));
  return out;
}
