// The Console's Change Set controls: the projection selector in the top bar ("Viewing: Baseline ▾"),
// the banner for the selected Change Set (Commit / Revert for an open draft; read-only note for a
// committed one), and the "Start a new Change Set" dialog opened from the Save menu.
// (Functions: Open Model, Start Change Set, Commit Change Set In View, Revert Change Set In View.)
import { useEffect, useRef, useState } from "react";
import { C, inputStyle, smallSelectStyle } from "../theme.js";
import { modelerName } from "../api.js";

export function ProjectionSelect({ changeSets, value, onChange }) {
  const drafts = (changeSets || []).filter((c) => c.status === "draft");
  const done = (changeSets || []).filter((c) => c.status === "committed" || c.status === "implemented");
  const known = !value || (changeSets || []).some((c) => c.id === value);
  return (
    <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, color: C.textDim }}>
      Viewing
      <select
        value={value || ""}
        onChange={(e) => onChange(e.target.value || null)}
        aria-label="Project the model through a Change Set"
        style={{ ...smallSelectStyle, minWidth: 220, maxWidth: 320 }}
      >
        <option value="">Baseline (current model)</option>
        {!known && <option value={value}>Selected Change Set</option>}
        {drafts.length > 0 && (
          <optgroup label="Open Change Sets — edit in them">
            {drafts.map((c) => <option key={c.id} value={c.id}>{c.title}{c.ticket ? ` · ${c.ticket}` : ""}</option>)}
          </optgroup>
        )}
        {done.length > 0 && (
          <optgroup label="Committed — read-only projection">
            {done.map((c) => <option key={c.id} value={c.id}>{c.title}{c.ticket ? ` · ${c.ticket}` : ""}</option>)}
          </optgroup>
        )}
      </select>
    </label>
  );
}

const btn = (color, filled) => ({
  background: filled ? color : "transparent", color: filled ? "#0b0b0b" : color, border: `1px solid ${color}`,
  borderRadius: 4, padding: "0 14px", height: 32, fontSize: 13, fontWeight: 500, cursor: "pointer",
  textTransform: "uppercase", letterSpacing: "0.4px",
});

export function ProjectionBanner({ projection, missing, busy, onCommit, onRevert, onLeave }) {
  if (missing || !projection) {
    return (
      <div role="status" style={{ background: C.amberBg, color: C.amber, padding: "8px 24px", fontSize: 14, display: "flex", gap: 12, alignItems: "center" }}>
        <span style={{ flex: 1 }}>The selected Change Set no longer exists — showing the current baseline.</span>
        <button type="button" onClick={onLeave} style={btn(C.amber, false)}>OK</button>
      </div>
    );
  }
  const isDraft = projection.status === "draft";
  return (
    <div role="status" aria-live="polite" style={{
      background: isDraft ? C.accentBg : C.panel, borderBottom: `1px solid ${C.line}`,
      padding: "8px 24px", fontSize: 14, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap",
    }}>
      <span style={{ fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px", color: isDraft ? C.amber : C.accent,
        border: `1px solid ${isDraft ? C.amber : C.accent}`, borderRadius: 16, padding: "1px 10px" }}>
        {isDraft ? "Open Change Set" : projection.status}
      </span>
      <strong style={{ fontWeight: 500 }}>{projection.title}</strong>
      {projection.ticket && <span style={{ color: C.textDim }}>{projection.ticket}</span>}
      <span style={{ color: C.textDim, flex: "1 1 260px", fontSize: 13 }}>
        {isDraft
          ? `${projection.staged} change${projection.staged === 1 ? "" : "s"} staged · Save goes into this Change Set; nothing changes on the baseline until you commit. "Used by" and other derived links show the baseline until then.`
          : "Read-only projection: the current baseline, marked with what this Change Set changed."}
      </span>
      {isDraft ? (
        <>
          <button type="button" disabled={busy || projection.staged === 0} onClick={onCommit} style={btn(C.green, true)}
            title={projection.staged === 0 ? "Nothing is staged yet" : "Merge every staged change into the baseline as one unit"}>
            {busy ? "Working…" : "Commit"}
          </button>
          <button type="button" disabled={busy} onClick={onRevert} style={btn(C.red, false)} title="Delete this Change Set and everything staged in it">
            Revert
          </button>
        </>
      ) : null}
      <button type="button" onClick={onLeave} style={btn(C.textDim, false)}>Back to baseline</button>
    </div>
  );
}

export function StartChangeSetDialog({ onStart, onCancel, initialTitle = "" }) {
  const [title, setTitle] = useState(initialTitle.slice(0, 200));
  const [ticket, setTicket] = useState("");
  const [name, setName] = useState(modelerName());
  const [busy, setBusy] = useState(false);
  const first = useRef(null);
  useEffect(() => { first.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  const field = (label, value, set, ref, required) => (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, color: C.textDim }}>
      {label}{required ? " *" : ""}
      <input ref={ref} value={value} onChange={(e) => set(e.target.value)} required={required} style={{ ...inputStyle }} />
    </label>
  );
  return (
    <div role="presentation" onClick={onCancel} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 50, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label="Start a new Change Set"
        onClick={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          if (!title.trim() || !name.trim()) return;
          setBusy(true);
          try { await onStart({ title: title.trim(), ticket: ticket.trim(), name: name.trim() }); } finally { setBusy(false); }
        }}
        style={{ background: C.panel, border: `1px solid ${C.lineStrong}`, borderRadius: 6, padding: 24, width: 420, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <strong style={{ fontSize: 16, fontWeight: 500 }}>Start a new Change Set</strong>
        <span style={{ fontSize: 13, color: C.textDim }}>
          A named group of changes to this System. Saves go into it until you commit it into the baseline or revert it.
        </span>
        {field("Title", title, setTitle, first, true)}
        {field("Ticket (optional)", ticket, setTicket, null, false)}
        {field("Your name", name, setName, null, true)}
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button type="button" onClick={onCancel} style={btn(C.textDim, false)}>Cancel</button>
          <button type="submit" disabled={busy || !title.trim() || !name.trim()} style={btn(C.accent, true)}>{busy ? "Starting…" : "Start"}</button>
        </div>
      </form>
    </div>
  );
}
