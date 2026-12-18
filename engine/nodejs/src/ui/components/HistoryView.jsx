// View Element History — the Console's read-only History tab. Lists an element's versions newest
// first (when, who, change note; a removal marked as such) and compares two of them, by default the
// latest with the one before. Each change is shown by what it touched, whether it was added,
// removed or changed, its value and what it means for the code — exactly as Diff Element states
// it (Guardrail: Presents The Model It Never Invents). Makes no write and offers no restore.
import { useEffect, useState } from "react";
import { C, MONO, selectStyle } from "../theme.js";
import { api, NotFound } from "../api.js";
import { Muted, SectionHead } from "./primitives.jsx";
import { buildUrl } from "../url.js";

const KIND_COLOR = { added: C.green, removed: C.red, changed: C.amber };
const KIND_BG = { added: C.greenBg, removed: C.redBg, changed: C.amberBg };

// Business-readable label for what a change touched.
const FIELD_LABEL = {
  element: "Element", name: "Name", elementType: "Kind", systemId: "System", relationships: "Relationship",
  steps: "Step", alternatives: "Outcome", result: "Main result", behavior: "Business rules",
  description: "Description", requirements: "Requirement", guardrails: "Guardrail", exposes: "Exposed Function",
  serves: "Serves", binding: "Binding", schema: "Schema", uses: "Uses", performs: "Performs", owns: "Owns",
  produces: "Produces", groups: "Groups", rationale: "Rationale", "x-notes": "Note",
};

function when(d) {
  if (!d) return "time not recorded";
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? String(d) : t.toLocaleString();
}

function show(v) {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

function versionLabel(v) {
  const tags = [v.current ? "current" : null, v.deleted ? "removed" : null].filter(Boolean).join(", ");
  return `v${v.version}${tags ? ` (${tags})` : ""} — ${when(v.createdAt)}`;
}

export { KIND_COLOR, KIND_BG, when };

export function HistoryView({ elementId, version, systemId, onGoTo }) {
  const [versions, setVersions] = useState(null);
  const [pick, setPick] = useState({ from: null, to: null });
  const [diff, setDiff] = useState(null);
  const [error, setError] = useState(null);

  // Reload the list whenever the element (or its current version, after a save) changes, and
  // reset the comparison to latest vs the one before.
  useEffect(() => {
    let live = true;
    setVersions(null); setDiff(null); setError(null);
    api.versions(elementId).then((items) => {
      if (!live) return;
      setVersions(items);
      const to = items[0]?.version ?? null;
      const from = items[1]?.version ?? null;
      setPick({ from, to });
    }).catch((e) => live && setError(e instanceof NotFound ? "No history is recorded for this element." : "History is unavailable right now."));
    return () => { live = false; };
  }, [elementId, version]);

  useEffect(() => {
    if (pick.from == null || pick.to == null || pick.from === pick.to) { setDiff(null); return; }
    let live = true;
    api.diff(elementId, pick.from, pick.to).then((d) => live && setDiff(d))
      .catch(() => live && setError("That comparison is unavailable."));
    return () => { live = false; };
  }, [elementId, pick.from, pick.to]);

  if (error) return <Muted>{error}</Muted>;
  if (!versions) return <Muted>Loading history…</Muted>;

  const byVersion = Object.fromEntries(versions.map((v) => [v.version, v]));
  const choose = (side) => (e) => setPick((p) => ({ ...p, [side]: Number(e.target.value) }));

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 18 }} aria-label="Version history">
      <SectionHead title="Versions" hint="Newest first. Each version records who changed it, when and why." />
      <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        {versions.map((v) => (
          <li key={v.version} style={{
            display: "flex", gap: 12, alignItems: "baseline", padding: "8px 12px", borderRadius: 4,
            background: C.panel, border: `1px solid ${pick.from === v.version || pick.to === v.version ? C.accentLine : C.line}`,
          }}>
            <span style={{ fontFamily: MONO, color: C.accent, minWidth: 40 }}>v{v.version}</span>
            <span style={{ color: C.textDim, fontSize: 13, minWidth: 170 }}>{when(v.createdAt)}</span>
            <span style={{ color: C.textDim, fontSize: 13, minWidth: 130 }}>{v.changedBy || "author not recorded"}</span>
            <span style={{ flex: 1, fontSize: 14 }}>
              {v.deleted && <strong style={{ color: C.red, marginRight: 6 }}>Removed.</strong>}
              {v.changeNote || <span style={{ color: C.textFaint }}>no change note</span>}
              {v.changeSetId && (
                <ChangeSetLabel id={v.changeSetId} title={v.changeSetTitle} systemId={systemId} onGoTo={onGoTo} />
              )}
            </span>
            {v.current && <span style={{ fontSize: 12, color: C.green }}>current</span>}
          </li>
        ))}
      </ol>

      {versions.length < 2 ? (
        <Muted>Only one version exists, so there is nothing to compare yet.</Muted>
      ) : (
        <>
          <SectionHead title="Compare" hint="What changed from one version to another, and what it means for the code." />
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ display: "flex", gap: 8, alignItems: "center", color: C.textDim, fontSize: 13 }}>
              From
              <select value={pick.from ?? ""} onChange={choose("from")} style={selectStyle} aria-label="Compare from version">
                {versions.map((v) => <option key={v.version} value={v.version}>{versionLabel(v)}</option>)}
              </select>
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center", color: C.textDim, fontSize: 13 }}>
              To
              <select value={pick.to ?? ""} onChange={choose("to")} style={selectStyle} aria-label="Compare to version">
                {versions.map((v) => <option key={v.version} value={v.version}>{versionLabel(v)}</option>)}
              </select>
            </label>
          </div>
          {pick.from === pick.to && <Muted>Pick two different versions to compare.</Muted>}
          {diff && <ChangeList diff={diff} toNote={byVersion[pick.to]?.changeNote} />}
        </>
      )}
    </section>
  );
}

// "via Change Set: <title>" — links to the System's Changes tab with that Change Set open, so the
// version is read as part of the whole change it belonged to.
function ChangeSetLabel({ id, title, systemId, onGoTo }) {
  const view = { systemId, elementId: systemId, pane: "changes", changeSet: id };
  const text = title || "untitled Change Set";
  const style = { display: "block", marginTop: 4, fontSize: 13, color: C.purple };
  if (!systemId || !onGoTo) return <span style={style}>via Change Set: {text}</span>;
  return (
    <span style={style}>
      via Change Set:{" "}
      <a
        href={buildUrl(view)}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // let the browser open a new tab
          e.preventDefault();
          onGoTo(view);
        }}
        style={{ color: C.purple, textDecoration: "underline" }}
        title="Open this Change Set in the System's Changes tab"
      >
        {text}
      </a>
    </span>
  );
}

function ChangeList({ diff, toNote }) {
  if (!diff.changes.length) return <Muted>No difference between v{diff.from} and v{diff.to}.</Muted>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <Muted>
        {diff.changes.length} change{diff.changes.length === 1 ? "" : "s"} from v{diff.from} to v{diff.to}
        {toNote ? ` — “${toNote}”` : ""}
      </Muted>
      <ChangeCards changes={diff.changes} />
    </div>
  );
}

// One card per change: what it touched, added/removed/changed, its value and its code implication.
// Shared with the Change Set review.
export function ChangeCards({ changes }) {
  return (
    <>
      {changes.map((c, i) => (
        <article key={i} style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: "10px 14px" }}>
          <header style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 6 }}>
            <span style={{
              fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px",
              color: KIND_COLOR[c.kind], background: KIND_BG[c.kind], borderRadius: 16, padding: "2px 10px",
            }}>{c.kind}</span>
            <span style={{ fontWeight: 500 }}>{FIELD_LABEL[c.field] || c.field}</span>
            {c.name && <span style={{ color: C.accent }}>{c.name}</span>}
            {c.verb && c.field === "relationships" && <span style={{ color: C.textDim, fontSize: 13 }}>({c.verb})</span>}
          </header>
          {c.value !== undefined && c.field !== "relationships" && (
            <pre style={{
              margin: "0 0 6px", fontFamily: MONO, fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word",
              background: C.code, borderRadius: 4, padding: "6px 8px", color: c.kind === "removed" ? C.textDim : C.text,
            }}>{show(c.value)}</pre>
          )}
          <p style={{ margin: 0, fontSize: 13, color: C.textDim }}>{c.implication}</p>
        </article>
      ))}
    </>
  );
}
