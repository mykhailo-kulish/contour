// The assistant panel (Ask The Assistant): read-only. It replaces the inspector while open.
// With no provider configured it shows the prompt to copy to the Modeler's own agent; with one, the
// scoping skill can be answered here. It has no Save and edits nothing — the engine offers a provider
// only read Functions (design/assistant.md).
import { useEffect, useRef, useState } from "react";
import { C } from "../theme.js";
import { api } from "../api.js";

const lab = { fontSize: 12, fontWeight: 500, letterSpacing: "0.8px", color: C.textDim, textTransform: "uppercase" };
const chip = (color, bg) => ({ display: "inline-flex", alignItems: "center", height: 22, padding: "0 10px", borderRadius: 16, fontSize: 12, color, background: bg, border: `1px solid ${color}`, whiteSpace: "nowrap" });
const btn = (primary, disabled) => ({
  height: 34, padding: "0 14px", borderRadius: 4, fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px",
  cursor: disabled ? "default" : "pointer", background: primary ? C.accentBg : "transparent",
  border: `1px solid ${disabled ? C.line : primary ? C.accent : C.accentLine}`, color: disabled ? C.textFaint : C.accent,
});
const PROVIDER = { anthropic: "Anthropic API", bedrock: "Amazon Bedrock" };

export function AssistantPanel({ systemId, element, changeSet, onOpenElement, onClose }) {
  const [settings, setSettings] = useState(null);
  const [skill, setSkill] = useState("contour-workshop");
  const [request, setRequest] = useState("");
  const [preview, setPreview] = useState(null); // { prompt, sent }
  const [result, setResult] = useState(null);   // the last Ask
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [gone, setGone] = useState(false);
  const [showSent, setShowSent] = useState(false);
  const seq = useRef(0);
  const focus = { systemId, elementId: element?.id || null, changeSetId: changeSet?.id || null };

  useEffect(() => { api.assistantSettings().then(setSettings).catch(() => setSettings({ provider: "none", skills: [] })); }, []);

  // What would be sent, and the prompt to copy: built by the engine, nothing leaves it.
  useEffect(() => {
    const n = ++seq.current;
    setResult(null);
    const t = setTimeout(() => {
      api.assistantRun({ ...focus, skill, request, ask: false })
        .then((r) => { if (n === seq.current) { setPreview(r); setGone(false); } })
        .catch(() => { if (n === seq.current) setGone(true); });
    }, 250);
    return () => clearTimeout(t);
  }, [systemId, element?.id, changeSet?.id, skill, request]); // eslint-disable-line react-hooks/exhaustive-deps

  const info = settings?.skills.find((s) => s.id === skill);
  const canAsk = !!info?.runsHere && !!request.trim() && !busy;
  const ask = async () => {
    setBusy(true); setResult(null);
    try { setResult(await api.assistantRun({ ...focus, skill, request, ask: true })); }
    catch { setGone(true); }
    finally { setBusy(false); }
  };
  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
  };
  const prompt = result?.prompt || preview?.prompt || "";
  const sent = result?.sent || preview?.sent || [];
  const answered = result?.outcome === "Answered";
  const fellBack = result && ["Refused", "Too Large", "Provider Unavailable"].includes(result.outcome);
  const mode = !settings ? null : settings.provider === "none"
    ? <span style={chip(C.amber, C.amberBg)}>No provider · copy mode</span>
    : <span style={chip(C.teal, C.tealBg)}>{PROVIDER[settings.provider]} · read-only</span>;

  return (
    <aside aria-label="Assistant" style={{ flex: "0 0 360px", maxWidth: "100%", boxSizing: "border-box", background: C.bg, borderLeft: `1px solid ${C.line}`, padding: "20px", display: "flex", flexDirection: "column", gap: 16, overflowY: "auto" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={lab}>Assistant</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          {mode}
          <button onClick={onClose} aria-label="Close the assistant" title="Close" style={{ background: "transparent", border: 0, color: C.textDim, fontSize: 18, cursor: "pointer" }}>✕</button>
        </span>
      </div>

      {settings?.problem && <div style={{ fontSize: 12, color: C.amber, lineHeight: 1.5 }}>The provider is not usable: {settings.problem} Showing prompts to copy.</div>}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span style={{ fontSize: 12, color: C.textDim }}>What is in focus</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          <span style={chip(C.accent, C.accentBg)}>System</span>
          {element && <span style={chip(C.accent, C.accentBg)}>{element.name}</span>}
          {changeSet && <span style={chip(C.green, C.greenBg)}>Draft: {changeSet.title}</span>}
        </div>
      </div>

      <div role="radiogroup" aria-label="Skill" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {(settings?.skills || []).map((s) => {
          const on = s.id === skill;
          return (
            <button key={s.id} role="radio" aria-checked={on} onClick={() => setSkill(s.id)} style={{
              textAlign: "left", cursor: "pointer", borderRadius: 4, padding: "10px 12px", color: C.text,
              background: on ? C.accentBg : "transparent", border: `1px solid ${on ? C.accent : C.line}`, display: "flex", flexDirection: "column", gap: 4,
            }}>
              <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 14, fontWeight: 500, color: on ? C.accent : C.text }}>{s.label}</span>
                {s.runsHere ? <span style={chip(C.green, C.greenBg)}>runs here</span>
                  : settings.provider !== "none" || s.reason ? <span style={chip(C.amber, C.amberBg)}>{s.reason ? "needs your code" : "copy a prompt"}</span> : null}
              </span>
              <span style={{ fontSize: 12, color: C.textDim }}>{s.description}</span>
            </button>
          );
        })}
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: C.textDim }}>
        What do you want to change?
        <textarea value={request} onChange={(e) => setRequest(e.target.value)} rows={3} maxLength={4000}
          style={{ boxSizing: "border-box", width: "100%", resize: "vertical", background: "transparent", color: C.text, border: `1px solid ${C.lineStrong}`, borderRadius: 4, padding: 12, fontSize: 14, lineHeight: 1.5, fontFamily: "inherit" }} />
      </label>

      {gone && <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5 }}>The System, element or Change Set in focus is no longer there. Choose again.</div>}

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {info?.runsHere && <button onClick={ask} disabled={!canAsk} style={btn(true, !canAsk)}>{busy ? "Asking…" : "Ask"}</button>}
        <button onClick={() => copy(prompt)} disabled={!prompt} style={btn(!info?.runsHere, !prompt)}>{copied ? "Copied" : info?.runsHere ? "Copy as prompt" : "Copy prompt"}</button>
        {!info?.runsHere && <span style={{ fontSize: 12, color: C.textDim }}>Nothing is sent anywhere.</span>}
      </div>

      {fellBack && (
        <div style={{ fontSize: 13, color: C.amber, lineHeight: 1.5 }}>
          {result.outcome === "Refused" ? "The provider declined to answer." : result.outcome === "Too Large" ? "The context is too large for the provider. Narrow the request or the focus." : "The provider could not be reached."}{" "}
          The prompt to copy is below.
        </div>
      )}

      {answered && (
        <div style={{ border: `1px solid ${C.line}`, borderRadius: 4, background: C.panel, padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>{result.answer || "No answer."}</div>
          {result.relied.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ fontSize: 12, color: C.textDim }}>Read</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {result.relied.map((e) => (
                  <button key={e.id} onClick={() => onOpenElement(e.id)} style={{ ...chip(C.accent, C.accentBg), cursor: "pointer" }}>{e.name}</button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {!answered && prompt && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <span style={lab}>Prompt for your agent</span>
          <pre style={{ margin: 0, border: `1px solid ${C.line}`, borderRadius: 4, background: C.panel, padding: 12, fontSize: 12, lineHeight: 1.6, color: C.textDim, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "ui-monospace, monospace" }}>{prompt}</pre>
          <span style={{ fontSize: 12, color: C.textFaint, lineHeight: 1.5 }}>Run it in an agent that has the Contour skills installed and the engine’s MCP Server connected.</span>
        </div>
      )}

      {sent.length > 0 && settings?.provider !== "none" && (
        <div style={{ border: `1px solid ${C.line}`, borderRadius: 4, padding: "10px 12px", fontSize: 12, color: C.textDim, lineHeight: 1.5 }}>
          <button onClick={() => setShowSent((v) => !v)} aria-expanded={showSent} style={{ background: "transparent", border: 0, color: C.text, padding: 0, cursor: "pointer", fontSize: 12 }}>
            {answered ? "What was sent" : "What will be sent"} {showSent ? "▴" : "▾"}
          </button>
          {showSent && <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>{sent.map((s, i) => <li key={i}>{s}</li>)}</ul>}
          {showSent && answered && result.read.length > 0 && (
            <div style={{ marginTop: 8 }}>Read on request: {result.read.map((r) => `${r.tool.replace(/_tool$/, "")} ${r.target}`).join("; ")}.</div>
          )}
        </div>
      )}
    </aside>
  );
}
