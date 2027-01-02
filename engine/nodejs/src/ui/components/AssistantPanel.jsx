// The assistant (Ask The Assistant): a read-only chat about the model and what is in scope. While open
// it lies over everything right of the tree, so the tree stays usable. What is in scope is what is
// opened there and what the Modeler adds, from any System, each filled in by the engine with what it
// uses and what depends on it. With a provider the questions are answered here; without
// one it shows the prompt to copy to the Modeler's own agent. The session lives in the browser only.
// Nothing here edits the model — the engine offers a provider only read Functions (design/assistant.md).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { C } from "../theme.js";
import { api } from "../api.js";
import { AssistantMarkdown } from "./AssistantMarkdown.jsx";

export const NEW_SESSION = { turns: [], added: [], removed: [], draft: "" };

const lab = { fontSize: 12, fontWeight: 500, letterSpacing: "0.8px", color: C.textDim, textTransform: "uppercase" };
const chip = (color, bg) => ({ display: "inline-flex", alignItems: "center", gap: 6, minHeight: 24, padding: "0 10px", borderRadius: 16, fontSize: 12, color, background: bg, border: `1px solid ${color}` });
const btn = (primary, disabled) => ({
  height: 32, padding: "0 12px", borderRadius: 4, fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px",
  cursor: disabled ? "default" : "pointer", background: primary ? C.accentBg : "transparent",
  border: `1px solid ${disabled ? C.line : primary ? C.accent : C.accentLine}`, color: disabled ? C.textFaint : C.accent,
});
const plain = { background: "transparent", border: 0, color: C.textDim, padding: 0, cursor: "pointer", fontSize: 12 };
const PROVIDER = { anthropic: "Anthropic API", bedrock: "Amazon Bedrock" };
const GROUPS = [["opened", "Opened"], ["uses", "It uses"], ["dependsOn", "Depends on it"], ["binds", "It binds"], ["added", "Added"]];
const FALLBACK = { Refused: "The provider declined to answer.", "Too Large": "The context is too large for the provider. Narrow the request or the scope.", "Provider Unavailable": "The provider could not be reached." };
const RAIL = 320;

// The area right of the tree, as the window shows it: `anchor` marks where it starts. A window too
// narrow to hold the tree beside it has the chat over everything.
function useCover(anchor) {
  const [box, setBox] = useState(null);
  useLayoutEffect(() => {
    const fit = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const beside = r.left >= 200;
      const next = { left: beside ? r.left : 0, top: beside ? Math.max(0, r.top) : 0 };
      setBox((b) => (b && b.left === next.left && b.top === next.top && b.width === window.innerWidth - next.left ? b : { ...next, width: window.innerWidth - next.left }));
    };
    fit();
    window.addEventListener("resize", fit);
    window.addEventListener("scroll", fit, { passive: true });
    return () => { window.removeEventListener("resize", fit); window.removeEventListener("scroll", fit); };
  });
  return box;
}

function Prompt({ text }) {
  return <pre style={{ margin: 0, border: `1px solid ${C.line}`, borderRadius: 4, background: C.panel, padding: 12, fontSize: 12, lineHeight: 1.6, color: C.textDim, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "ui-monospace, monospace" }}>{text}</pre>;
}

function CopyButton({ text, label, primary }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
  };
  return <button onClick={copy} disabled={!text} style={btn(primary, !text)}>{copied ? "Copied" : label}</button>;
}

function Turn({ turn, onOpenElement }) {
  const [open, setOpen] = useState(null); // "read" | "sent"
  const result = turn.result;
  const answered = result?.outcome === "Answered";
  const toggle = (k) => setOpen((v) => (v === k ? null : k));
  const links = [...(result?.relied || []), ...turn.scope];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ alignSelf: "flex-end", maxWidth: "85%", background: C.accentBg, borderRadius: "10px 10px 2px 10px", padding: "10px 14px", lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{turn.request}</div>
      {!result && !turn.error && <div role="status" style={{ fontSize: 13, color: C.textDim }}>Reading the model…</div>}
      {turn.error && <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5 }}>{turn.error}</div>}
      {answered && <AssistantMarkdown text={result.answer || "No answer."} elements={links} onOpenElement={onOpenElement} />}
      {result && !answered && (
        <>
          <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5 }}>{FALLBACK[result.outcome] || ""} Copy the prompt to your own agent instead.</div>
          <Prompt text={result.prompt} />
        </>
      )}
      {result && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {answered && <CopyButton text={result.answer} label="Copy answer" />}
          {!answered && <CopyButton text={result.prompt} label="Copy prompt" />}
          {answered && result.relied.length > 0 && <button onClick={() => toggle("read")} aria-expanded={open === "read"} style={plain}>Read {result.relied.length} element{result.relied.length === 1 ? "" : "s"} {open === "read" ? "▴" : "▾"}</button>}
          {result.outcome !== "Prompt To Copy" && <button onClick={() => toggle("sent")} aria-expanded={open === "sent"} style={plain}>What was sent {open === "sent" ? "▴" : "▾"}</button>}
        </div>
      )}
      {open === "read" && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {result.relied.map((e) => <button key={e.id} onClick={() => onOpenElement(e.id)} style={{ ...chip(C.accent, C.accentBg), cursor: "pointer" }}>{e.name}</button>)}
        </div>
      )}
      {open === "sent" && (
        <div style={{ fontSize: 12, color: C.textDim, lineHeight: 1.5 }}>
          <ul style={{ margin: 0, paddingLeft: 18 }}>{result.sent.map((s, i) => <li key={i}>{s}</li>)}</ul>
          {result.read?.length > 0 && <div style={{ marginTop: 8 }}>Read on request: {result.read.map((r) => `${r.tool.replace(/_tool$/, "")} ${r.target}`).join("; ")}.</div>}
        </div>
      )}
    </div>
  );
}

export function AssistantPanel({ systemId, opened, rule, changeSet, elements, systems, session, onSession, onOpenElement, onClose }) {
  const [settings, setSettings] = useState(null);
  const [suggested, setSuggested] = useState([]);
  const [preview, setPreview] = useState(null); // { prompt, sent, rules }
  const [gone, setGone] = useState(false);
  const [showSent, setShowSent] = useState(false);
  const anchor = useRef(null), thread = useRef(null), seq = useRef(0), turnIds = useRef(Date.now());
  const box = useCover(anchor);
  const stacked = !!box && box.width < 860; // no room for the context column beside the conversation
  // Opening an element from the chat closes it, so the element is seen; the session is kept.
  const openElement = (id) => { onOpenElement(id); onClose(); };
  const { turns, added, removed, draft } = session;
  const set = (patch) => onSession((s) => ({ ...s, ...(typeof patch === "function" ? patch(s) : patch) }));

  useEffect(() => { api.assistantSettings().then(setSettings).catch(() => setSettings({ provider: "none" })); }, []);

  // What is in scope: the opened element (or what a rule in focus binds) and what was added, each filled
  // in by the engine. What the Modeler took out stays out.
  // A System can be in scope too, whole.
  const byId = new Map([...systems.map((x) => [x.id, { ...x, kind: "System", systemId: x.id }]), ...elements.map((e) => [e.id, e])]);
  const addedHere = added.filter((id) => byId.has(id));
  const ruleKey = rule ? `${rule.kind}:${rule.name}:${rule.ids.join(",")}` : "";
  const openedId = !rule && opened ? opened.id : null;
  const item = (id, group) => ({ id, name: byId.get(id)?.name ?? opened?.name, group, elementType: byId.get(id)?.kind, systemId: byId.get(id)?.systemId });
  const bound = rule ? [...new Set(rule.ids)].filter((id) => byId.has(id)).slice(0, 50).map((id) => item(id, "binds")) : [];
  useEffect(() => {
    let live = true;
    setSuggested([...(openedId ? [item(openedId, "opened")] : []), ...addedHere.map((id) => item(id, "added"))]);
    if (openedId || addedHere.length) {
      api.assistantScope(systemId, openedId, addedHere, changeSet?.id)
        .then((r) => { if (live) setSuggested(r.elements); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [systemId, openedId, addedHere.join(","), changeSet?.id, elements]); // eslint-disable-line react-hooks/exhaustive-deps
  // Opening an element brings it back, even if it was taken out before.
  useEffect(() => {
    if (openedId && removed.includes(openedId)) set((s) => ({ removed: s.removed.filter((id) => id !== openedId) }));
  }, [openedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const scope = [...bound, ...suggested.filter((e) => !bound.some((b) => b.id === e.id))].filter((e) => !removed.includes(e.id));
  const answeredTurns = turns.filter((t) => t.result?.outcome === "Answered");
  const payload = (request) => ({
    systemId, changeSetId: changeSet?.id || null, request,
    elementIds: scope.map((e) => e.id), rule: rule ? { kind: rule.kind, name: rule.name } : null,
    history: answeredTurns.map((t) => ({ request: t.request, answer: t.result.answer })),
  });

  // What would be sent, and the prompt to copy: built by the engine, nothing leaves it.
  useEffect(() => {
    const n = ++seq.current;
    const t = setTimeout(() => {
      api.assistantRun({ ...payload(draft), ask: false })
        .then((r) => { if (n === seq.current) { setPreview(r); setGone(false); } })
        .catch(() => { if (n === seq.current) { setPreview(null); setGone(true); } });
    }, 250);
    return () => clearTimeout(t);
  }, [systemId, changeSet?.id, draft, scope.map((e) => e.id).join(","), ruleKey, answeredTurns.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bring the start of the latest turn into view when it is asked and when it is answered.
  const last = turns[turns.length - 1];
  useLayoutEffect(() => {
    const t = thread.current, el = t?.lastElementChild?.lastElementChild;
    if (el && turns.length) t.scrollTop = el.offsetTop - t.offsetTop - 8;
  }, [turns.length, last?.result, last?.error]);

  const runsHere = !!settings && settings.provider !== "none";
  const busy = turns.some((t) => !t.result && !t.error);
  const canAsk = runsHere && !!draft.trim() && !busy;
  const ask = async () => {
    if (!canAsk) return;
    const id = ++turnIds.current;
    const body = { ...payload(draft.trim()), ask: true };
    const update = (patch) => set((s) => ({ turns: s.turns.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
    set((s) => ({ draft: "", turns: [...s.turns, { id, request: draft.trim(), scope: scope.map((e) => ({ id: e.id, name: e.name })) }] }));
    try { update({ result: await api.assistantRun(body) }); }
    catch { update({ error: "No answer: something in scope may be gone, or the engine could not be reached." }); set((s) => ({ draft: s.draft || body.request })); }
  };

  const add = (id) => set((s) => ({ added: [...new Set([...s.added, id])], removed: s.removed.filter((x) => x !== id) }));
  const takeOut = (id) => set((s) => ({ added: s.added.filter((x) => x !== id), removed: [...new Set([...s.removed, id])] }));
  const edited = added.length > 0 || removed.length > 0;
  const systemName = (id) => systems.find((x) => x.id === id)?.name;
  // Every System, the one in focus first; another System can also be added whole.
  const choices = [...systems].sort((a, b) => (a.id === systemId ? -1 : b.id === systemId ? 1 : a.name.localeCompare(b.name))).map((sys) => ({
    ...sys,
    whole: sys.id !== systemId && !scope.some((s) => s.id === sys.id),
    items: elements.filter((e) => e.systemId === sys.id && e.id !== sys.id && !scope.some((s) => s.id === e.id)).sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((g) => g.whole || g.items.length);

  const mode = !settings ? null : settings.provider === "none"
    ? <span style={chip(C.amber, C.amberBg)}>No provider · copy mode</span>
    : <span style={chip(C.teal, C.tealBg)}>{PROVIDER[settings.provider]} · read-only</span>;

  return (
    <>
      <span ref={anchor} aria-hidden="true" style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1 }} />
      <section aria-label="Assistant" style={{
        position: "fixed", right: 0, bottom: 0, left: box?.left ?? 0, top: box?.top ?? 0, zIndex: 1300,
        visibility: box ? "visible" : "hidden", boxSizing: "border-box", background: C.bg,
        borderLeft: `1px solid ${C.line}`, display: "flex", flexDirection: "column", minHeight: 0,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "12px 20px", borderBottom: `1px solid ${C.line}` }}>
          <span style={lab}>Assistant</span>
          {mode}
          {changeSet && <span style={chip(C.green, C.greenBg)}>Draft: {changeSet.title}</span>}
          <span style={{ flex: 1 }} />
          <button onClick={() => set({ turns: [], added: [], removed: [], draft: "" })} disabled={!turns.length && !edited && !draft} style={btn(false, !turns.length && !edited && !draft)}>New session</button>
          <button onClick={onClose} aria-label="Close the assistant" title="Close" style={btn(false, false)}>✕</button>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: stacked ? "column" : "row" }}>
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
            <div ref={thread} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "20px 24px" }}>
              <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
                {settings?.problem && <div style={{ fontSize: 12, color: C.amber, lineHeight: 1.5 }}>The provider is not usable: {settings.problem} Showing the prompt to copy.</div>}
                {settings && !runsHere && preview?.prompt && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={lab}>Prompt for your agent</span>
                    <Prompt text={preview.prompt} />
                    <span style={{ fontSize: 12, color: C.textFaint, lineHeight: 1.5 }}>Nothing is sent anywhere. Run it in an agent that has the Contour skills installed and the engine’s MCP Server connected.</span>
                  </div>
                )}
                {!turns.length && runsHere && <div style={{ fontSize: 13, color: C.textDim, lineHeight: 1.6 }}>Ask anything about this System or what is in scope. The assistant reads the model and answers; it edits nothing. The session is kept in this browser tab until you reload.</div>}
                {turns.map((t) => <div key={t.id}><Turn turn={t} onOpenElement={openElement} /></div>)}
              </div>
            </div>

            <div style={{ width: "100%", maxWidth: 928, margin: "0 auto", boxSizing: "border-box", padding: "0 24px 16px" }}>
              {gone && <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5, paddingBottom: 8 }}>Something in focus or in scope is no longer there. Start a new session.</div>}
              <div style={{ border: `1px solid ${C.lineStrong}`, borderRadius: 8, background: C.panel, padding: "10px 12px", display: "flex", alignItems: "flex-end", gap: 12 }}>
                <label style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: C.textDim }}>
                  {turns.length ? "Ask a follow-up" : "Ask about the model"}
                  <textarea value={draft} onChange={(e) => set({ draft: e.target.value })} rows={3} maxLength={4000} autoFocus
                    placeholder={runsHere ? "Enter sends, Shift+Enter adds a line" : ""}
                    onKeyDown={(e) => { if (runsHere && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); ask(); } }}
                    style={{ boxSizing: "border-box", width: "100%", resize: "vertical", maxHeight: 240, background: "transparent", color: C.text, border: 0, fontSize: 14, lineHeight: 1.5, fontFamily: "inherit" }} />
                </label>
                {runsHere
                  ? <button onClick={ask} disabled={!canAsk} style={btn(true, !canAsk)}>{busy ? "Asking…" : "Ask"}</button>
                  : <CopyButton text={preview?.prompt} label="Copy prompt" primary />}
              </div>
            </div>
          </div>

          <aside aria-label="Context" style={{
            boxSizing: "border-box", overflowY: "auto", padding: "16px 20px", display: "flex", flexDirection: "column", gap: 20,
            ...(stacked ? { flex: "0 0 auto", maxHeight: "32%", borderTop: `1px solid ${C.line}` } : { flex: `0 0 ${RAIL}px`, borderLeft: `1px solid ${C.line}` }),
          }}>
            <div role="group" aria-label="In scope" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <span style={lab}>In scope</span>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", fontSize: 12, color: C.textDim }}>
                <span>{scope.length ? "Filled in from what you opened and added" : `The whole of ${systemName(systemId) ?? "this System"}`}</span>
                {edited && <button onClick={() => set({ added: [], removed: [] })} style={{ ...plain, color: C.accent }}>Reset</button>}
              </div>
              {GROUPS.map(([group, title]) => {
                const items = scope.filter((e) => e.group === group);
                if (!items.length) return null;
                return (
                  <div key={group} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span style={{ fontSize: 12, color: C.textDim }}>{title}</span>
                    <span style={{ display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0 }}>
                      {items.map((e) => {
                        const how = e.via ? (opened ? e.via.replace(` ${opened.name}`, "") : e.via) : null;
                        const other = e.elementType === "System" ? "whole System" : e.systemId && e.systemId !== systemId ? systemName(e.systemId) : null;
                        return (
                          <span key={e.id} title={e.group === "uses" ? `${e.of} ${e.via} it` : e.via || e.elementType} style={chip(other ? C.teal : C.accent, other ? C.tealBg : C.accentBg)}>
                            <button onClick={() => openElement(e.id)} title={`Open ${e.name}`} style={{ ...plain, color: "inherit" }}>{e.name}{how ? ` · ${how}` : ""}{other ? ` · ${other}` : ""}</button>
                            <button onClick={() => takeOut(e.id)} aria-label={`Take ${e.name} out of scope`} style={{ ...plain, color: "inherit" }}>✕</button>
                          </span>
                        );
                      })}
                    </span>
                  </div>
                );
              })}
              <select aria-label="Add an element to the scope" value="" onChange={(e) => { if (e.target.value) add(e.target.value); }}
                style={{ height: 32, width: "100%", background: C.panel, color: C.accent, border: `1px solid ${C.accentLine}`, borderRadius: 4, padding: "0 6px", fontSize: 12 }}>
                <option value="">+ Add element or System</option>
                {choices.map((g) => (
                  <optgroup key={g.id} label={g.name}>
                    {g.whole && <option value={g.id}>All of {g.name}</option>}
                    {g.items.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.kind})</option>)}
                  </optgroup>
                ))}
              </select>
            </div>

            {preview?.rules?.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <span style={lab}>Rules that bind these ({preview.rules.length})</span>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: C.textDim, lineHeight: 1.6 }}>{preview.rules.map((r) => <li key={r}>{r}</li>)}</ul>
              </div>
            )}

            {runsHere && preview?.sent?.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
                <button onClick={() => setShowSent((v) => !v)} aria-expanded={showSent} style={plain}>What will be sent {showSent ? "▴" : "▾"}</button>
                {showSent && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: C.textDim, lineHeight: 1.6 }}>{preview.sent.map((x, i) => <li key={i}>{x}</li>)}</ul>}
              </div>
            )}
          </aside>
        </div>
      </section>
    </>
  );
}
