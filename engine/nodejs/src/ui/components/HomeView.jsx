// System Home (View System Home): one System at a glance — how sound the model is, what to fix next,
// which Change Set is open, where the code stands, and which neighbour Systems it touches. Read-only:
// it edits nothing; every button opens something that does (design/home.md, canvas/Home.dc.html).
import { useEffect, useState } from "react";
import { C } from "../theme.js";
import { api } from "../api.js";

const lab = { fontSize: 12, fontWeight: 500, letterSpacing: "0.8px", color: C.textDim, textTransform: "uppercase" };
const panel = { border: `1px solid ${C.line}`, borderRadius: 4, background: C.panel };
const chip = (color, bg) => ({ display: "inline-flex", alignItems: "center", height: 22, padding: "0 10px", borderRadius: 16, fontSize: 12, color, background: bg, border: `1px solid ${color}`, whiteSpace: "nowrap" });
const link = { background: "transparent", border: 0, padding: 0, color: C.accent, cursor: "pointer", fontSize: "inherit", textAlign: "left" };

function ago(iso) {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

function Stat({ n, label, sub, color }) {
  return (
    <div style={{ flex: "1 1 120px", ...panel, borderLeft: `3px solid ${color}`, padding: "14px 16px" }}>
      <div style={{ fontSize: 30, fontWeight: 500, color, lineHeight: 1.1 }}>{n}</div>
      <div style={{ fontSize: 14, marginTop: 4 }}>{label}</div>
      <div style={{ fontSize: 12, color: C.textDim, marginTop: 2 }}>{sub}</div>
    </div>
  );
}

function Start({ title, sub, onClick, primary, disabled }) {
  return (
    <button onClick={onClick} disabled={disabled} style={{
      flex: "1 1 150px", textAlign: "left", cursor: disabled ? "default" : "pointer", padding: "14px 16px", borderRadius: 4,
      display: "flex", flexDirection: "column", gap: 6, color: C.text, opacity: disabled ? 0.5 : 1,
      background: primary ? C.accentBg : C.panel, border: `1px solid ${primary ? C.accent : C.line}`,
    }}>
      <span style={{ fontSize: 15, fontWeight: 500, color: primary ? C.accent : C.text }}>{title}</span>
      <span style={{ fontSize: 12, color: C.textDim, lineHeight: 1.45 }}>{sub}</span>
    </button>
  );
}

function Side({ title, children }) {
  return (
    <section style={{ ...panel, padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
      <span style={lab}>{title}</span>
      {children}
    </section>
  );
}

const STATUS = { draft: [C.amber, C.amberBg], committed: [C.green, C.greenBg], implemented: [C.accent, C.accentBg], abandoned: [C.textDim, "transparent"] };
const Status = ({ s }) => <span style={chip(...(STATUS[s] || STATUS.abandoned))}>{s}</span>;

export function HomeView({ systemId, changeSetId, stamp, actors, onOpen, onOpenDef, onOpenSystem, onOpenChangeSet, onStartChangeSet, onNewFunction, onAssistant }) {
  const [home, setHome] = useState(null);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState("all");
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    let live = true;
    setError(false);
    api.systemHome(systemId, changeSetId).then((h) => { if (live) setHome(h); }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [systemId, changeSetId, stamp]);

  if (error) return <div style={{ color: C.amber, fontSize: 14 }}>This System’s home could not be read. Try again in a moment.</div>;
  if (!home) return <div style={{ color: C.textDim, fontSize: 14 }}>Reading the model…</div>;

  const { counts, queue } = home;
  const shown = queue.filter((q) => filter === "all" || q.kind === filter);
  const top = shown.slice(0, 4);
  const fix = (q) => {
    const t = q.affects[0];
    if (!t) return null;
    return () => (t.kind === "bundle" ? onOpenDef("Bundle", t.name) : onOpen(t.id));
  };
  const draft = home.changeSets.active[0];

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 20, alignItems: "flex-start" }}>
      <div style={{ flex: "1 1 460px", minWidth: 0, display: "flex", flexDirection: "column", gap: 18 }}>
        <div style={{ fontSize: 14, color: C.textDim, lineHeight: 1.5 }}>
          {home.draft ? <>Reading through the draft <strong style={{ color: C.text }}>{home.draft.title}</strong>. </> : null}{home.verdict}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
          <Stat n={counts.wrong} label="Wrong" sub="contradict the model" color={C.red} />
          <Stat n={counts.gaps} label="Gaps" sub="still to fill in" color={C.amber} />
          <Stat n={counts.complete} label="Complete" sub={`of ${counts.total} elements`} color={C.green} />
          <Stat n={counts.unusedBundles} label="Unused Bundles" sub="no element names them" color={C.teal} />
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
          <Start primary title="Start a Change Set" sub={draft ? "A draft is already open. Commit or revert it first." : "Open a draft to work in. Saves are staged into it until you commit."}
            disabled={!!draft || !onStartChangeSet} onClick={() => onStartChangeSet(null)} />
          <Start title="Model a new Function" sub={picking ? "For which Actor?" : "Start from an Actor and what it needs; gaps guide the rest."}
            disabled={!actors.length} onClick={() => setPicking((v) => !v)} />
          <Start title="Ask the assistant" sub="Ask about this model and what you have open. Answers here if a provider is set; otherwise copy a prompt for your own agent."
            onClick={onAssistant} />
        </div>
        {picking && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {actors.map((a) => (
              <button key={a.id} onClick={() => { setPicking(false); onNewFunction(a); }} style={{ ...chip(C.accent, C.accentBg), height: 30, cursor: "pointer" }}>{a.name}</button>
            ))}
          </div>
        )}

        <section style={{ ...panel }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "12px 16px", borderBottom: `1px solid ${C.line}`, flexWrap: "wrap" }}>
            <span style={lab}>What needs attention</span>
            <span style={{ display: "inline-flex", gap: 6 }}>
              {[["all", `All · ${queue.length}`, C.accent, C.accentBg], ["wrong", `Wrong · ${counts.wrong}`, C.red, C.redBg], ["gap", `Gaps · ${counts.gaps}`, C.amber, C.amberBg]].map(([k, text, col, bg]) => (
                <button key={k} onClick={() => setFilter(k)} aria-pressed={filter === k}
                  style={{ ...chip(col, filter === k ? bg : "transparent"), cursor: "pointer", opacity: filter === k ? 1 : 0.7 }}>{text}</button>
              ))}
            </span>
          </div>
          {top.length === 0 && <div style={{ padding: 16, fontSize: 14, color: C.textDim }}>Nothing needs attention.</div>}
          {top.map((q, i) => {
            const go = fix(q);
            const first = q.affects[0];
            return (
              <div key={i} style={{ display: "flex", gap: 12, padding: "14px 16px", borderTop: i ? `1px solid ${C.line}` : 0 }}>
                <span style={{ width: 10, height: 10, borderRadius: "50%", flex: "none", marginTop: 5, background: q.kind === "wrong" ? C.red : C.amber }} />
                <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    {first && <span style={{ fontSize: 15, fontWeight: 500 }}>{first.name}</span>}
                    {first && <span style={chip(C.accent, C.accentBg)}>{first.type === "DataObject" ? "Data Object" : first.type}</span>}
                    <span style={chip(q.kind === "wrong" ? C.red : C.amber, q.kind === "wrong" ? C.redBg : C.amberBg)}>{q.kind === "wrong" ? "Wrong" : "Gap"}</span>
                    <span style={{ marginLeft: "auto", fontSize: 12, color: C.textDim }}>affects {q.affects.length || 1} element{q.affects.length > 1 ? "s" : ""}</span>
                  </div>
                  <div style={{ fontSize: 14, lineHeight: 1.5 }}>{q.finding}</div>
                  {(q.topDown || q.bottomUp) && (
                    <div style={{ fontSize: 12, color: C.textDim, lineHeight: 1.5 }}>
                      {q.topDown && <div><strong style={{ color: C.text }}>Top-down:</strong> {q.topDown}</div>}
                      {q.bottomUp && <div><strong style={{ color: C.text }}>Bottom-up:</strong> {q.bottomUp}</div>}
                    </div>
                  )}
                </div>
                <button onClick={go || undefined} disabled={!go} style={{ alignSelf: "flex-start", height: 34, padding: "0 16px", background: "transparent", color: go ? C.accent : C.textFaint, border: `1px solid ${go ? C.accentLine : C.line}`, borderRadius: 4, fontSize: 12, fontWeight: 500, letterSpacing: "0.4px", textTransform: "uppercase", cursor: go ? "pointer" : "default" }}>Fix</button>
              </div>
            );
          })}
          {shown.length > 0 && (
            <div style={{ padding: "10px 16px", borderTop: `1px solid ${C.line}`, fontSize: 12, color: C.textDim }}>
              Ordered by wrongness first, then by how many elements each fix touches. Showing {top.length} of {shown.length}.
            </div>
          )}
        </section>
      </div>

      <aside aria-label="System status" style={{ flex: "0 1 300px", minWidth: 240, display: "flex", flexDirection: "column", gap: 14 }}>
        <Side title="Change Set">
          {draft ? (
            <>
              <button onClick={() => onOpenChangeSet(draft.id)} style={{ ...link, fontSize: 15, fontWeight: 500 }}>{draft.title}</button>
              <span style={{ fontSize: 12, color: C.textDim }}>Draft · {draft.staged} element{draft.staged === 1 ? "" : "s"} touched</span>
              <span><Status s="draft" /></span>
            </>
          ) : <span style={{ fontSize: 13, color: C.textDim }}>No draft is open. You are looking at the current model.</span>}
        </Side>

        <Side title="Code baseline">
          {home.baselines.length === 0 && <span style={{ fontSize: 13, color: C.textDim }}>This System has no Components yet.</span>}
          {home.baselines.map((b) => (
            <div key={b.componentId} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13 }}>
              <button onClick={() => onOpen(b.componentId)} style={link}>{b.component}</button>
              {b.revision
                ? <span title={b.repository} style={{ color: C.textDim }}>{b.revision.slice(0, 7)} · {ago(b.updatedAt)}</span>
                : <span style={{ color: C.textFaint }}>no baseline</span>}
            </div>
          ))}
          <span style={{ fontSize: 12, color: C.textFaint, lineHeight: 1.4 }}>The revision each Component’s record was last anchored to. It is a record, not a check that the code matches.</span>
        </Side>

        <Side title="Connected Systems">
          {home.connected.length === 0 && <span style={{ fontSize: 13, color: C.textDim }}>No other System depends on this one or is used by it.</span>}
          {home.connected.map((c) => (
            <div key={c.id} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 14 }}>
                <button onClick={() => onOpenSystem(c.id)} style={link}>{c.name}</button>
                <span style={{ color: c.wrong ? C.red : c.gaps ? C.amber : C.green, fontSize: 12 }}>{c.wrong ? `${c.wrong} wrong` : c.gaps ? `${c.gaps} gaps` : "complete"}</span>
              </span>
              <span style={{ fontSize: 12, color: C.textDim }}>{c.relation === "depends on" ? "This System depends on it" : "It uses this System"}{c.halfOpen ? " · half-open: nothing modeled behind it" : ""}</span>
            </div>
          ))}
        </Side>

        <Side title="Recent Change Sets">
          {home.changeSets.recent.length === 0 && <span style={{ fontSize: 13, color: C.textDim }}>No Change Sets yet.</span>}
          {home.changeSets.recent.map((c) => (
            <div key={c.id} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <span style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                <button onClick={() => onOpenChangeSet(c.id)} style={{ ...link, fontSize: 14 }}>{c.title}</button>
                <Status s={c.status} />
              </span>
              <span style={{ fontSize: 12, color: C.textDim }}>{c.openedBy ? `Opened by ${c.openedBy.replace(/ via Contour .*/, "")} · ` : ""}{ago(c.openedAt)}</span>
            </div>
          ))}
        </Side>
      </aside>
    </div>
  );
}
