// The assistant panel (Ask The Assistant): a read-only session beside the editor. It replaces the
// inspector while open. With a provider the scoping skill is answered here, one turn after another;
// without one it shows the prompt to copy to the Modeler's own agent. What is in scope follows the
// element that is open, until the Modeler edits it. The session lives in the browser only. The panel
// has no Save and edits nothing — the engine offers a provider only read Functions
// (design/assistant.md).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { C } from "../theme.js";
import { api } from "../api.js";
import { AssistantMarkdown } from "./AssistantMarkdown.jsx";

export const NEW_SESSION = { turns: [], picked: null, skill: "contour", draft: "" };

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
const MIN_WIDTH = 360;
let lastWidth = null; // kept while the page is open

const clampWidth = (w) => Math.max(MIN_WIDTH, Math.min(w, Math.max(MIN_WIDTH, window.innerWidth - 320)));

// The panel's height is what is left of the window below its top edge, so the composer stays in view.
function useFittedHeight(ref) {
  const [height, setHeight] = useState(null);
  useLayoutEffect(() => {
    const fit = () => ref.current && setHeight(window.innerHeight - Math.max(0, ref.current.getBoundingClientRect().top));
    fit();
    window.addEventListener("resize", fit);
    window.addEventListener("scroll", fit, { passive: true });
    return () => { window.removeEventListener("resize", fit); window.removeEventListener("scroll", fit); };
  });
  return height;
}

// A window too narrow to hold the editor and the panel side by side: the panel lies over the editor.
function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1100);
  useEffect(() => {
    const check = () => setNarrow(window.innerWidth < 1100);
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);
  return narrow;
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
          <CopyButton text={result.prompt} label={answered ? "Copy as prompt" : "Copy prompt"} />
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

export function AssistantPanel({ systemId, opened, rule, changeSet, elements, session, onSession, onOpenElement, onClose }) {
  const [settings, setSettings] = useState(null);
  const [suggested, setSuggested] = useState([]);
  const [preview, setPreview] = useState(null); // { prompt, sent, rules }
  const [gone, setGone] = useState(false);
  const [show, setShow] = useState(null);       // "rules" | "sent"
  const [wide, setWide] = useState(false);
  const [width, setWidth] = useState(() => lastWidth || clampWidth(Math.min(680, window.innerWidth * 0.46)));
  const aside = useRef(null), thread = useRef(null), seq = useRef(0), turnIds = useRef(Date.now());
  const height = useFittedHeight(aside);
  const narrow = useNarrow();
  const overlay = wide || narrow;
  // Opening an element from the panel must leave it visible.
  const openElement = (id) => { setWide(false); onOpenElement(id); if (narrow) onClose(); };
  const { turns, picked, skill, draft } = session;
  const set = (patch) => onSession((s) => ({ ...s, ...(typeof patch === "function" ? patch(s) : patch) }));

  useEffect(() => { api.assistantSettings().then(setSettings).catch(() => setSettings({ provider: "none", skills: [] })); }, []);

  // What the open element brings into scope. A rule brings the elements it binds.
  const ruleKey = rule ? `${rule.kind}:${rule.name}:${rule.ids.join(",")}` : "";
  useEffect(() => {
    let live = true;
    if (rule) {
      const byId = new Map(elements.map((e) => [e.id, e]));
      setSuggested([...new Set(rule.ids)].filter((id) => byId.has(id)).slice(0, 50).map((id) => ({ id, name: byId.get(id).name, group: "binds" })));
    } else if (opened) {
      setSuggested([{ id: opened.id, name: opened.name, group: "opened" }]);
      api.assistantScope(systemId, opened.id, changeSet?.id)
        .then((r) => { if (live) setSuggested(r.elements); })
        .catch(() => {});
    } else setSuggested([]);
    return () => { live = false; };
  }, [systemId, opened?.id, ruleKey, changeSet?.id, elements]); // eslint-disable-line react-hooks/exhaustive-deps

  const scope = picked ?? suggested;
  const answeredTurns = turns.filter((t) => t.result?.outcome === "Answered");
  const payload = (request) => ({
    systemId, changeSetId: changeSet?.id || null, skill, request,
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
  }, [systemId, changeSet?.id, skill, draft, scope.map((e) => e.id).join(","), ruleKey, answeredTurns.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bring the start of the latest turn into view when it is asked and when it is answered.
  const last = turns[turns.length - 1];
  useLayoutEffect(() => {
    const box = thread.current, el = box?.lastElementChild;
    if (el && turns.length) box.scrollTop = el.offsetTop - box.offsetTop - 8;
  }, [turns.length, last?.result, last?.error]);

  const info = settings?.skills.find((s) => s.id === skill);
  const runsHere = !!info?.runsHere;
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

  const edit = (next) => set({ picked: next });
  const addable = elements.filter((e) => !scope.some((s) => s.id === e.id)).sort((a, b) => a.name.localeCompare(b.name));

  const resizeTo = (w) => { lastWidth = clampWidth(w); setWidth(lastWidth); };
  const drag = (e) => {
    e.preventDefault();
    const from = e.clientX, start = width, handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => resizeTo(start + from - ev.clientX);
    const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  const mode = !settings ? null : settings.provider === "none"
    ? <span style={chip(C.amber, C.amberBg)}>No provider · copy mode</span>
    : <span style={chip(C.teal, C.tealBg)}>{PROVIDER[settings.provider]} · read-only</span>;

  return (
    <aside ref={aside} aria-label="Assistant" style={{
      boxSizing: "border-box", background: C.bg, display: "flex", minHeight: 0,
      ...(overlay ? { position: "fixed", inset: 0, zIndex: 1300 }
        : { flex: `0 0 ${width}px`, maxWidth: "100%", position: "sticky", top: 0, alignSelf: "flex-start", height: height ?? "100vh" }),
    }}>
      {!overlay && (
        <div role="separator" aria-orientation="vertical" aria-label="Resize the assistant" aria-valuenow={Math.round(width)} tabIndex={0}
          onPointerDown={drag}
          onKeyDown={(e) => { if (e.key === "ArrowLeft") resizeTo(width + 40); if (e.key === "ArrowRight") resizeTo(width - 40); }}
          style={{ flex: "0 0 8px", cursor: "col-resize", touchAction: "none", borderLeft: `1px solid ${C.line}`, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <span style={{ width: 3, height: 44, borderRadius: 2, background: C.lineStrong }} />
        </div>
      )}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "12px 20px", borderBottom: `1px solid ${C.line}` }}>
          <span style={lab}>Assistant</span>
          {mode}
          <span style={{ flex: 1 }} />
          <button onClick={() => set({ turns: [], picked: null, draft: "" })} disabled={!turns.length && !picked && !draft} style={btn(false, !turns.length && !picked && !draft)}>New session</button>
          {!narrow && <button onClick={() => setWide((v) => !v)} aria-pressed={wide} aria-label={wide ? "Back beside the editor" : "Expand to full width"} title={wide ? "Back beside the editor" : "Expand to full width"} style={btn(false, false)}>⤢</button>}
          <button onClick={onClose} aria-label="Close the assistant" title="Close" style={btn(false, false)}>✕</button>
        </div>

        <div ref={thread} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 20px" }}>
          <div style={{ maxWidth: 820, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
            {settings?.problem && <div style={{ fontSize: 12, color: C.amber, lineHeight: 1.5 }}>The provider is not usable: {settings.problem} Showing prompts to copy.</div>}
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

        <div style={{ width: "100%", maxWidth: 860, margin: "0 auto", boxSizing: "border-box", padding: "0 20px 16px" }}>
          {gone && <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5, paddingBottom: 8 }}>Something in focus or in scope is no longer there. Start a new session.</div>}
          <div style={{ border: `1px solid ${C.lineStrong}`, borderRadius: 8, background: C.panel, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: C.textDim }}>
              {turns.length ? "Ask a follow-up" : "Ask about the model"}
              <textarea value={draft} onChange={(e) => set({ draft: e.target.value })} rows={2} maxLength={4000}
                placeholder={runsHere ? "Enter sends, Shift+Enter adds a line" : ""}
                onKeyDown={(e) => { if (runsHere && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); ask(); } }}
                style={{ boxSizing: "border-box", width: "100%", resize: "vertical", maxHeight: 200, background: "transparent", color: C.text, border: 0, fontSize: 14, lineHeight: 1.5, fontFamily: "inherit" }} />
            </label>

            <div role="group" aria-label="In scope" style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: `1px solid ${C.line}`, paddingTop: 10, maxHeight: 180, overflowY: "auto" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: C.textDim }}>
                <span style={{ color: C.text, fontWeight: 500 }}>
                  {picked ? "In scope · edited by you" : scope.length ? "In scope · added from what you opened" : "In scope · the whole System"}
                </span>
                {changeSet && <span style={chip(C.green, C.greenBg)}>Draft: {changeSet.title}</span>}
                <span style={{ flex: 1 }} />
                {picked && <button onClick={() => edit(null)} style={plain}>Follow what I open</button>}
                {preview?.rules?.length > 0 && <button onClick={() => setShow((v) => (v === "rules" ? null : "rules"))} aria-expanded={show === "rules"} style={plain}>Rules that bind these ({preview.rules.length}) {show === "rules" ? "▴" : "▾"}</button>}
              </div>
              {show === "rules" && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: C.textDim, lineHeight: 1.6 }}>{(preview?.rules || []).map((r) => <li key={r}>{r}</li>)}</ul>}
              {GROUPS.map(([group, title]) => {
                const items = scope.filter((e) => e.group === group);
                if (!items.length) return null;
                return (
                  <div key={group} style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                    <span style={{ flex: "0 0 96px", fontSize: 12, color: C.textDim, lineHeight: "24px" }}>{title}</span>
                    <span style={{ display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0 }}>
                      {items.map((e) => {
                        const how = e.via && opened ? e.via.replace(` ${opened.name}`, "") : null;
                        return (
                          <span key={e.id} title={e.via || e.elementType} style={chip(C.accent, C.accentBg)}>
                            {e.name}{how ? ` · ${how}` : ""}
                            <button onClick={() => edit(scope.filter((x) => x.id !== e.id))} aria-label={`Take ${e.name} out of scope`} style={{ ...plain, color: C.accent }}>✕</button>
                          </span>
                        );
                      })}
                    </span>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <select aria-label="Skill" value={skill} onChange={(e) => set({ skill: e.target.value })} title={info?.description}
                style={{ height: 32, maxWidth: 220, background: C.panel, color: C.text, border: `1px solid ${C.lineStrong}`, borderRadius: 4, padding: "0 6px", fontSize: 12 }}>
                {(settings?.skills || []).map((s) => <option key={s.id} value={s.id}>{s.label}{s.reason ? " (needs your code)" : ""}</option>)}
              </select>
              <select aria-label="Add an element to the scope" value="" onChange={(e) => { const el = addable.find((x) => x.id === e.target.value); if (el) edit([...scope, { id: el.id, name: el.name, group: "added" }]); }}
                style={{ height: 32, maxWidth: 160, background: C.panel, color: C.accent, border: `1px solid ${C.accentLine}`, borderRadius: 4, padding: "0 6px", fontSize: 12 }}>
                <option value="">+ Add element</option>
                {addable.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.kind})</option>)}
              </select>
              {runsHere && preview?.sent?.length > 0 && <button onClick={() => setShow((v) => (v === "sent" ? null : "sent"))} aria-expanded={show === "sent"} style={plain}>What will be sent {show === "sent" ? "▴" : "▾"}</button>}
              <span style={{ flex: 1 }} />
              {runsHere
                ? <button onClick={ask} disabled={!canAsk} style={btn(true, !canAsk)}>{busy ? "Asking…" : "Ask"}</button>
                : <CopyButton text={preview?.prompt} label="Copy prompt" primary />}
            </div>
            {show === "sent" && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: C.textDim, lineHeight: 1.6, maxHeight: 140, overflowY: "auto" }}>{(preview?.sent || []).map((s, i) => <li key={i}>{s}</li>)}</ul>}
          </div>
        </div>
      </div>
    </aside>
  );
}
