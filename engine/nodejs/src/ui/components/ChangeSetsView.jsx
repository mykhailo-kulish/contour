// Review Change Set — the Console's read-only Changes tab on a System. Lists the System's Change
// Sets newest first (title, ticket, status, who opened it and, for a draft, what it stages), and
// shows the chosen one before and after through Preview Change Set: each touched element and
// definition with what changed and what it means for the code, elements a commit healed marked
// as cascaded, the elements in every System that reference a changed definition, and for a draft
// whether it would commit — moved targets, refused writes, contradictions it would introduce and
// gaps it would open. The Console neither stages, commits nor abandons (those go through MCP).
import { useEffect, useRef, useState } from "react";
import { C, MONO } from "../theme.js";
import { api, NotFound } from "../api.js";
import { Muted, SectionHead } from "./primitives.jsx";
import { ChangeCards, when } from "./HistoryView.jsx";

const STATUS_COLOR = { draft: C.amber, committed: C.accent, implemented: C.green, abandoned: C.textFaint };

function Chip({ color, children }) {
  return (
    <span style={{
      fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px",
      color, border: `1px solid ${color}`, borderRadius: 16, padding: "1px 10px",
    }}>{children}</span>
  );
}

// `openId`/`onOpenId` make the open Change Set part of the shareable view (?v=changes&cs=<id>);
// uncontrolled when not given.
export function ChangeSetsView({ systemId, openId: openProp, onOpenId, onGoTo, kindOf }) {
  const [items, setItems] = useState(null);
  const [openState, setOpenState] = useState(null);
  const openId = onOpenId ? openProp ?? null : openState;
  const setOpenId = onOpenId || setOpenState;
  const openRef = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    setItems(null); setError(null);
    api.changeSets(systemId).then((xs) => live && setItems(xs))
      .catch(() => live && setError("Change Sets are unavailable right now."));
    return () => { live = false; };
  }, [systemId]);

  // A linked Change Set (from a version's label) is scrolled into view once the list is there.
  useEffect(() => {
    if (items && openId && openRef.current) openRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [items, openId]);

  if (error) return <Muted>{error}</Muted>;
  if (!items) return <Muted>Loading Change Sets…</Muted>;
  const missing = openId && !items.some((x) => x.changeSet.id === openId);
  if (!items.length) {
    return <Muted>No Change Sets for this System yet. They are opened, staged and committed through the Contour MCP Server.</Muted>;
  }

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 18 }} aria-label="Change Sets">
      <SectionHead title="Change Sets" hint="Newest first. Open one to see it before and after." />
      {missing && <Muted>The linked Change Set does not belong to this System or no longer exists.</Muted>}
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        {items.map(({ changeSet: s, targets }) => (
          <li key={s.id} ref={openId === s.id ? openRef : null}>
            <button
              type="button"
              onClick={() => setOpenId(openId === s.id ? null : s.id)}
              aria-expanded={openId === s.id}
              style={{
                width: "100%", textAlign: "left", display: "flex", gap: 12, alignItems: "center", cursor: "pointer",
                padding: "10px 12px", borderRadius: 4, background: C.panel, color: C.text, font: "inherit",
                border: `1px solid ${openId === s.id ? C.accentLine : C.line}`,
              }}
            >
              <Chip color={STATUS_COLOR[s.status] || C.textDim}>{s.status}</Chip>
              <span style={{ flex: 1, fontSize: 14 }}>
                {s.title}
                {s.ticket && <span style={{ color: C.textDim, marginLeft: 8 }}>{s.ticket}</span>}
              </span>
              <span style={{ color: C.textDim, fontSize: 13 }}>{s.openedBy || "—"}</span>
              <span style={{ color: C.textDim, fontSize: 13, minWidth: 160 }}>{when(s.committedAt || s.openedAt)}</span>
            </button>
            {s.status === "draft" && targets.length > 0 && openId !== s.id && (
              <Muted style={{ display: "block", padding: "4px 12px" }}>
                Changing: {targets.map((t) => t.name).join(", ")}
              </Muted>
            )}
            {openId === s.id && (
              <Review id={s.id} systemId={systemId} onGoTo={onGoTo} kindOf={kindOf} />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// A System's and a Component's diagrams are dependency views, which carry no Change Set marks, so
// only the other kinds get a link to their own marked diagram (Review Change Set).
const NO_MARKS = new Set(["System", "Component"]);

function Review({ id, systemId, onGoTo, kindOf }) {
  const [p, setP] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let live = true;
    api.changeSet(id).then((x) => live && setP(x))
      .catch((e) => live && setError(e instanceof NotFound ? "This Change Set no longer exists." : "This Change Set can't be shown right now."));
    return () => { live = false; };
  }, [id]);

  if (error) return <Muted style={{ display: "block", padding: 12 }}>{error}</Muted>;
  if (!p) return <Muted style={{ display: "block", padding: 12 }}>Loading…</Muted>;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, padding: "12px 0 4px 16px", borderLeft: `2px solid ${C.accentLine}`, marginTop: 6 }}>
      {p.draft && <Verdict p={p} />}
      {!p.changes.length && <Muted>Nothing is staged in this Change Set.</Muted>}
      {p.changes.map((t) => (
        <div key={`${t.targetKind}:${t.id}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
            <strong style={{ fontSize: 15 }}>{t.name}</strong>
            <span style={{ color: C.textDim, fontSize: 13 }}>
              {t.targetKind === "Element" ? "element" : t.targetKind}
              {t.operation === "delete" ? " — removed" : ""}
            </span>
            {t.cascaded && <span style={{ color: C.purple, fontSize: 12 }} title="Not staged: re-stored by the commit because it referred to a staged element.">cascaded</span>}
            {onGoTo && t.targetKind === "Element" && t.id !== systemId && !NO_MARKS.has(kindOf ? kindOf(t.id) : undefined) && (
              <button
                type="button"
                onClick={() => onGoTo({ systemId, elementId: t.id, pane: "diagram", changeSet: id })}
                style={{
                  background: "transparent", border: `1px solid ${C.accentLine}`, color: C.accent,
                  borderRadius: 4, padding: "2px 10px", fontSize: 12, cursor: "pointer",
                }}
              >
                Show in diagram
              </button>
            )}
          </div>
          {t.changes.length ? <ChangeCards changes={t.changes} /> : <Muted>No difference.</Muted>}
        </div>
      ))}
      {p.impact.length > 0 && (
        <div>
          <SectionHead title="Also affected" hint="These elements reference a changed Requirement or Guardrail: their records did not change, but what they must satisfy did." />
          <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 14 }}>
            {p.impact.map((i) => (
              <li key={i.id}>{i.name} <span style={{ color: C.textDim }}>({i.elementType}, {i.systemName})</span></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Whether the draft would commit now, and every reason it would not (Preview Change Set).
function Verdict({ p }) {
  const ok = p.wouldCommit;
  const reasons = [
    ...p.moved.map((m) => `${m.name} changed since it was staged (staged against v${m.baseVersion}, now v${m.currentVersion}).`),
    ...p.rejected,
    ...p.contradictions.map((x) => `[${x.rule}] ${x.finding}`),
  ];
  return (
    <div role="status" style={{
      borderRadius: 4, padding: "10px 14px", border: `1px solid ${ok ? C.green : C.red}`, background: ok ? C.greenBg : C.redBg,
    }}>
      <strong style={{ color: ok ? C.green : C.red }}>{ok ? "Would commit cleanly." : "Would be refused."}</strong>
      {reasons.length > 0 && (
        <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 13 }}>
          {reasons.map((r, i) => <li key={i} style={{ fontFamily: r.startsWith("[") ? MONO : "inherit" }}>{r}</li>)}
        </ul>
      )}
      {p.gaps.length > 0 && (
        <p style={{ margin: "6px 0 0", fontSize: 13, color: C.amber }}>
          It would leave {p.gaps.length} new gap{p.gaps.length === 1 ? "" : "s"} to fill in:{" "}
          {p.gaps.map((g) => g.finding).join("; ")}
        </p>
      )}
    </div>
  );
}
