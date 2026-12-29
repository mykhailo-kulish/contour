// The center pane: dispatches to the right body for the selected element's kind
// and owns the local editing buffer + Save. The buffer is seeded from the loaded
// element and patched as the user types; Save serializes it to a Store Element
// request and hands it to useModel (which calls the BFF -> Contour). Nothing is
// persisted locally.
import { useEffect, useState } from "react";
import { C } from "../theme.js";
import { EditorHeader, DescriptionField, descLabel } from "./EditorHeader.jsx";
import { FunctionEditor } from "./FunctionEditor.jsx";
import { InterfaceEditor } from "./InterfaceEditor.jsx";
import { SchemaEditor } from "./SchemaEditor.jsx";
import { ReqGuardPanel } from "./ReqGuardPanel.jsx";
import { BundleMembers, DefinitionMeta, ResolvedContents } from "./DefinitionEditor.jsx";
import { DiagramView } from "./DiagramView.jsx";
import { HistoryView } from "./HistoryView.jsx";
import { ChangeSetsView } from "./ChangeSetsView.jsx";
import { HomeView } from "./HomeView.jsx";
import { AddButton } from "./primitives.jsx";
import { writeSteps, writeAlternatives, writeSchema, writeBinding, writeExposes, fmtType } from "../model.js";

// Requirement, Guardrail and Bundle definitions: edited here, written through Define Requirement or
// Guardrail / Define Bundle (onDefine) and removed through Delete Definition (onDelete) — never Save Element.
const isDef = (k) => k === "Requirement" || k === "Guardrail" || k === "Bundle";

// Build the Store Element record body from the editing buffer, by kind.
function buildRecord(buf, world) {
  const body = {};
  if (buf.description && buf.description.trim()) body.description = buf.description.trim();
  if (buf.kind === "Function") {
    const steps = writeSteps(buf.steps);
    if (steps.length) body.steps = steps;
    if (String(buf.result || "").trim()) body.result = buf.result.trim();
    const alts = writeAlternatives(buf.alts);
    if (Object.keys(alts).length) body.alternatives = alts;
    if (String(buf.behavior || "").trim()) body.behavior = buf.behavior.trim();
  }
  if (buf.kind === "Actor" && buf.uses.length) body.uses = buf.uses;
  // A Component's allocation (performs/owns/produces) and rationale are not
  // edited in this form yet; carry the stored values through untouched so
  // saving a Component's description or attachments never drops its edges.
  if (buf.kind === "Component") {
    const src = buf.body || {};
    for (const k of ["performs", "owns", "produces", "rationale"]) {
      if (src[k] !== undefined) body[k] = src[k];
    }
  }
  if ((buf.kind === "DataObject" || buf.kind === "Event") && buf.schema) {
    const schema = writeSchema(buf.schema, (f) => fmtType(f, buf.id, world || {}));
    if (schema !== undefined) body.schema = schema;
  }
  // An Interface's channel record (contour.md §3.3): who it serves, its binding,
  // and the Functions it exposes with their operation/request/responses. The
  // Component it sits on is derived from `exposes`, never stored here.
  if (buf.kind === "Interface") {
    if (String(buf.serves || "").trim()) body.serves = buf.serves.trim();
    const binding = writeBinding(buf.binding);
    if (binding !== undefined) body.binding = binding;
    const exposes = writeExposes(buf.exposes, (f) => fmtType(f, buf.id, world || {}));
    if (exposes !== undefined) body.exposes = exposes;
    // Carry a stored rationale through untouched (not edited in this form yet).
    const src = buf.body || {};
    if (src.rationale !== undefined) body.rationale = src.rationale;
  }
  if (buf.requirements && buf.requirements.length) body.requirements = buf.requirements;
  if (buf.guardrails && buf.guardrails.length) body.guardrails = buf.guardrails;
  if (buf.bundles && buf.bundles.length) body.bundles = buf.bundles;
  return body;
}

function Counts({ counts }) {
  const Card = ({ n, label }) => (
    <div style={{ flex: "1 1 140px", background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: "16px 18px" }}>
      <div style={{ fontSize: 28, fontWeight: 500 }}>{n}</div>
      <div style={{ fontSize: 13, color: C.textDim }}>{label}</div>
    </div>
  );
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
      <Card n={counts.actors} label="Actors" />
      <Card n={counts.functions} label="Functions" />
      <Card n={counts.data} label="Data Objects" />
      <Card n={counts.events} label="Events" />
    </div>
  );
}

function UsesList({ uses, elementsById, status, onOpen, onNewFunction }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <span style={{ fontSize: 13, fontWeight: 500, color: C.text }}>Uses</span>
      {uses.map((name) => {
        const fn = Object.values(elementsById || {}).find((e) => e.kind === "Function" && e.name === name);
        const dot = fn ? ({ wrong: C.red, gaps: C.amber, complete: C.green }[status(fn)]) : C.amber;
        return (
          <button key={name} onClick={() => fn && onOpen(fn.id)}
            style={{ textAlign: "left", display: "flex", alignItems: "center", gap: 12, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: "12px 16px", color: C.text, cursor: "pointer", minHeight: 52 }}>
            <span style={{ width: 8, height: 8, borderRadius: "50%", background: dot, flex: "none" }} />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 15, fontWeight: 500 }}>{name}</span>
              <span style={{ display: "block", fontSize: 13, color: C.textDim, marginTop: 2 }}>{fn?.description || "—"}</span>
            </span>
            <span style={{ color: C.textDim, fontSize: 18 }} aria-hidden="true">›</span>
          </button>
        );
      })}
      {uses.length === 0 && <span style={{ fontSize: 13, color: C.textDim }}>No Functions yet.</span>}
      <AddButton size="lg" onClick={onNewFunction}>+ New Function for this Actor</AddButton>
    </div>
  );
}

const CHANGE_COLOR = { added: C.green, removed: C.red, changed: C.amber };
const CHANGE_TEXT = { added: "+ Added", removed: "− Removed", changed: "~ Changed" };

export function Editor({
  element, world, elementsById, counts, reqOptions, grOptions, bnOptions = [], deprecated,
  // For a definition: { categories, homeLabel, partOf, resolved, reqOptions, grOptions, bnOptions, canDelete }.
  defContext = null, onDelete, onOpenDef,
  status, onOpen, onSave, onDefine, onNewFunction, saving, componentOfFunction, systemNameById,
  view: viewProp, onView, openChangeSet, onOpenChangeSet, onGoTo,
  // Projection: `readOnly` for a committed Change Set (or an element it removed); `draftTitle` while a
  // Change Set is active (Save stages into it); `onStartChangeSet(payload|null)` opens a new one.
  readOnly = false, readOnlyReason = "", draftTitle = null, onStartChangeSet,
  // System Home: when the model last changed (to re-read), opening a definition or a System, the assistant.
  homeStamp, onOpenSystem, onAssistant,
}) {
  const [buf, setBuf] = useState(element);
  const [dirty, setDirty] = useState(false);
  const [viewState, setViewState] = useState("form"); // "form" | "diagram" (fallback when uncontrolled)
  // Controlled by App (for the shareable-view URL) when `onView` is given.
  const view = viewProp != null ? viewProp : viewState;
  const setView = (v) => { if (onView) onView(v); else setViewState(v); };

  // Reseed when the selected element changes (by id) or reloads (by version).
  // Reset to the form view whenever a different element is opened — unless the
  // view is controlled by App (which decides the pane, e.g. from the URL).
  useEffect(() => { setBuf(element); setDirty(false); if (onView == null) setViewState("form"); }, [element.id, element.version, element.change, openChangeSet]);
  const [menuOpen, setMenuOpen] = useState(false);

  const patch = (p) => { setBuf((b) => ({ ...b, ...p })); setDirty(true); };
  const kind = buf.kind;
  // A diagram exists only for real stored elements (not Requirement/Guardrail
  // definition pseudo-elements, which carry "req:"/"gr:" ids and no graph).
  const hasDiagram = !isDef(kind) && !!buf.id;
  // A System opens on its Home; its form is the "Details" tab. Every other element opens on its form.
  const isSystem = kind === "System" && !!buf.id;
  const showHome = isSystem && view === "form";
  const showForm = isSystem ? view === "details" : view === "form";

  const buildPayload = () => ({
    element: { id: buf.id || undefined, name: buf.name, elementType: kind, systemId: kind === "System" ? null : buf.systemId },
    record: buildRecord(buf, world),
    relationships: [],
    ...(buf.id && Number.isInteger(buf.version) ? { expectedVersion: buf.version } : {}),
  });

  const save = async () => {
    if (readOnly) return;
    if (isDef(kind)) {
      // A refused save (Version Conflict, Name Taken, …) keeps the Modeler's edits in the form.
      const ok = await onDefine(buf);
      if (ok !== false) setDirty(false);
      return;
    }
    const payload = {
      element: { id: buf.id || undefined, name: buf.name, elementType: kind, systemId: kind === "System" ? null : buf.systemId },
      record: buildRecord(buf, world),
      relationships: [], // step/ownership edges are derived from the record on save
      // The version this element was opened at: a save over someone else's newer save is refused.
      ...(buf.id && Number.isInteger(buf.version) ? { expectedVersion: buf.version } : {}),
    };
    await onSave(payload);
    setDirty(false);
  };

  return (
    <main style={{ flex: "1 1 480px", minWidth: 0, boxSizing: "border-box", padding: "28px 32px", display: "flex", flexDirection: "column", gap: 22, overflowY: "auto" }}>
      <EditorHeader
        kind={kind}
        sub={buf.sub}
        name={buf.name}
        onName={(v) => patch({ name: v })}
      />

      {hasDiagram && (
        <div style={{ display: "flex", gap: 2, alignSelf: "flex-start", background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: 2 }}>
          {[...(isSystem ? [["form", "Home"], ["details", "Details"]] : [["form", "Form"]]), ["diagram", "Diagram"], ["history", "History"], ...(kind === "System" ? [["changes", "Changes"]] : [])].map(([v, label]) => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              style={{
                background: view === v ? C.accentBg : "transparent",
                color: view === v ? C.accent : C.textDim,
                border: view === v ? `1px solid ${C.accentLine}` : "1px solid transparent",
                borderRadius: 3, padding: "6px 16px", fontSize: 13, fontWeight: 500, cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {view === "diagram" && hasDiagram && <DiagramView element={buf} changeSetId={openChangeSet} onChangeSet={onOpenChangeSet} />}

      {view === "history" && hasDiagram && <HistoryView elementId={buf.id} version={buf.version} systemId={buf.systemId} onGoTo={onGoTo} />}

      {view === "changes" && kind === "System" && buf.id && <ChangeSetsView systemId={buf.id} openId={openChangeSet} onOpenId={onOpenChangeSet} onGoTo={onGoTo} kindOf={(id) => elementsById?.[id]?.kind} />}

      {showHome && (
        <HomeView
          systemId={buf.id}
          changeSetId={openChangeSet}
          stamp={homeStamp}
          actors={Object.values(elementsById || {}).filter((x) => x.kind === "Actor")}
          onOpen={onOpen}
          onOpenDef={onOpenDef}
          onOpenSystem={onOpenSystem}
          onOpenChangeSet={onOpenChangeSet}
          onStartChangeSet={onStartChangeSet}
          onNewFunction={onNewFunction}
          onAssistant={onAssistant}
        />
      )}

      {showForm && (
      <>
      {readOnly && (
        <div role="note" style={{ fontSize: 13, color: C.amber, background: C.amberBg, borderRadius: 4, padding: "8px 12px" }}>
          {readOnlyReason || "Read-only projection."}
        </div>
      )}
      {buf.change && !readOnly && (
        <div role="note" style={{ fontSize: 13, color: CHANGE_COLOR[buf.change], border: `1px solid ${CHANGE_COLOR[buf.change]}`, borderRadius: 4, padding: "6px 12px", alignSelf: "flex-start" }}>
          {CHANGE_TEXT[buf.change]} in this Change Set
        </div>
      )}
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: "flex", flexDirection: "column", gap: 22 }}>
      <DescriptionField
        label={descLabel(kind)}
        value={buf.description}
        onChange={(v) => patch({ description: v })}
      />

      {kind === "System" && <Counts counts={counts} />}

      {kind === "Actor" && (
        <UsesList uses={buf.uses} elementsById={elementsById} status={status} onOpen={onOpen} onNewFunction={() => onNewFunction(buf)} />
      )}

      {kind === "Function" && (
        <FunctionEditor el={buf} world={world} elementsById={elementsById} componentOfFunction={componentOfFunction} systemNameById={systemNameById} onPatch={patch} onOpen={onOpen} />
      )}

      {kind === "Interface" && (
        <InterfaceEditor el={buf} world={world} elementsById={elementsById} onPatch={patch} onOpen={onOpen} />
      )}

      {isDef(kind) && defContext && (
        <DefinitionMeta
          buf={buf}
          patch={patch}
          categories={defContext.categories}
          homeLabel={defContext.homeLabel}
          partOf={defContext.partOf}
          onOpenBundle={(n) => onOpenDef && onOpenDef("Bundle", n)}
        />
      )}

      {kind === "Bundle" && defContext && (
        <>
          <BundleMembers
            buf={buf}
            patch={patch}
            reqOptions={defContext.reqOptions}
            grOptions={defContext.grOptions}
            bnOptions={typeof defContext.bnOptions === "function" ? defContext.bnOptions(buf) : defContext.bnOptions || []}
            deprecated={deprecated}
            onOpen={onOpenDef}
          />
          <ResolvedContents entries={defContext.resolved(buf)} onOpen={(k, n) => onOpenDef && onOpenDef(k, n)} />
        </>
      )}

      {(kind === "DataObject" || kind === "Event") && buf.schema && (
        <SchemaEditor kind={kind} schema={buf.schema} ownerId={buf.id} world={world} onChange={(schema) => patch({ schema })} />
      )}

      {!isDef(kind) && (
        <ReqGuardPanel
          requirements={buf.requirements}
          guardrails={buf.guardrails}
          bundles={buf.bundles || []}
          reqOptions={reqOptions.filter((n) => !buf.requirements.includes(n))}
          grOptions={grOptions.filter((n) => !buf.guardrails.includes(n))}
          bnOptions={bnOptions.filter((n) => !(buf.bundles || []).includes(n))}
          deprecated={deprecated}
          onChange={(p) => patch(p)}
          onOpen={(k, n) => onOpenDef && onOpenDef(k, n)}
          onNewReq={async () => {
            // Define the reusable Requirement, then attach it to the *local*
            // buffer only — the element is written to Contour on Save, never on
            // create ("Nothing is saved until Save button is pressed").
            const name = await onDefine({ __newDef: "Requirement", attachTo: buf });
            if (name && !buf.requirements.includes(name)) patch({ requirements: [...buf.requirements, name] });
          }}
          onNewGr={async () => {
            const name = await onDefine({ __newDef: "Guardrail", attachTo: buf });
            if (name && !buf.guardrails.includes(name)) patch({ guardrails: [...buf.guardrails, name] });
          }}
        />
      )}

      </fieldset>

      {!readOnly && (
      <div style={{ display: "flex", gap: 10, alignItems: "center", paddingTop: 4, position: "relative" }}>
        {/* Save is a split button: Save (direct to the baseline, or into the active Change Set), and
            a menu with Start a new Change Set… */}
        <div style={{ display: "inline-flex" }}>
          <button
            onClick={save}
            disabled={saving}
            style={{
              display: "inline-flex", alignItems: "center", gap: 8,
              background: dirty ? C.accent : "transparent",
              color: dirty ? "#0b0b0b" : C.text,
              border: `1px solid ${dirty ? C.accent : C.lineStrong}`,
              borderRadius: onStartChangeSet && !draftTitle ? "4px 0 0 4px" : 4,
              padding: "0 18px", height: 40, fontSize: 14, fontWeight: 500,
              textTransform: "uppercase", letterSpacing: "0.4px", cursor: "pointer",
            }}
          >
            {saving ? "Saving…" : !dirty ? "Saved" : draftTitle ? "Save to Change Set" : "Save"}
          </button>
          {onStartChangeSet && !draftTitle && (
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="More save options"
              onClick={() => setMenuOpen((o) => !o)}
              style={{
                background: dirty ? C.accent : "transparent", color: dirty ? "#0b0b0b" : C.text,
                border: `1px solid ${dirty ? C.accent : C.lineStrong}`, borderLeft: `1px solid ${dirty ? "rgba(0,0,0,0.25)" : C.lineStrong}`,
                borderRadius: "0 4px 4px 0", width: 36, height: 40, cursor: "pointer", fontSize: 12,
              }}
            >▾</button>
          )}
        </div>
        {menuOpen && (
          <div role="menu" style={{
            position: "absolute", bottom: 46, left: 0, zIndex: 5, background: C.panel, border: `1px solid ${C.lineStrong}`,
            borderRadius: 4, boxShadow: "0 4px 12px rgba(0,0,0,0.4)", minWidth: 240,
          }}>
            <button
              role="menuitem"
              type="button"
              onClick={() => { setMenuOpen(false); onStartChangeSet(!isDef(kind) && dirty ? buildPayload() : null); }}
              style={{ display: "block", width: "100%", textAlign: "left", background: "transparent", border: 0, color: C.text, padding: "10px 14px", fontSize: 14, cursor: "pointer" }}
            >
              Start a new Change Set…
              <span style={{ display: "block", fontSize: 12, color: C.textDim, marginTop: 2 }}>
                {dirty && !isDef(kind) ? "This edit becomes its first change; further saves go into it until you commit or revert." : "Further saves go into it until you commit or revert."}
              </span>
            </button>
          </div>
        )}
        {isDef(kind) && defContext?.canDelete && onDelete && (
          <button
            type="button"
            onClick={() => onDelete(buf)}
            disabled={saving}
            style={{
              background: "transparent", color: C.red, border: `1px solid ${C.red}`, borderRadius: 4,
              padding: "0 16px", height: 40, fontSize: 14, fontWeight: 500, textTransform: "uppercase",
              letterSpacing: "0.4px", cursor: "pointer",
            }}
          >
            {draftTitle ? "Delete in Change Set" : "Delete"}
          </button>
        )}
        {dirty && <span style={{ fontSize: 13, color: C.textDim }}>
          {draftTitle ? `Unsaved — Save stages it into “${draftTitle}”; nothing changes on the baseline until the Change Set is committed.` : "Unsaved changes — Contour will validate on save."}
        </span>}
      </div>
      )}
      </>
      )}
    </main>
  );
}
