// Plan a change (Plan a Change): a worksheet about one change, beside the editor. It replaces the
// inspector while open. What the change touches, what must stay true and what is already broken are
// read from the model; with a provider, Suggest adds what changes and what the Modeler has to decide.
// There is no conversation: each suggestion is made from the brief and the decisions, and nothing is
// kept beyond this browser tab. The assistant writes nothing; Add and Start Change Set are the
// Console's own actions, run on the Modeler's click (design/assistant.md).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { C } from "../theme.js";
import { api } from "../api.js";
import { AssistantMarkdown } from "./AssistantMarkdown.jsx";

export const NEW_PLAN = { request: "", subject: null, result: null, answers: {}, decided: [] };

const lab = { fontSize: 12, fontWeight: 500, letterSpacing: "0.8px", color: C.textDim, textTransform: "uppercase", margin: 0 };
const chip = (color, bg) => ({ display: "inline-block", padding: "1px 8px", borderRadius: 16, fontSize: 11, whiteSpace: "nowrap", color, background: bg, border: `1px solid ${color}` });
const btn = (primary, disabled) => ({
  height: 32, padding: "0 12px", borderRadius: 4, fontSize: 12, fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.4px", whiteSpace: "nowrap",
  cursor: disabled ? "default" : "pointer", background: primary && !disabled ? C.accentBg : "transparent",
  border: `1px solid ${disabled ? C.line : primary ? C.accent : C.accentLine}`, color: disabled ? C.textFaint : C.accent,
});
const plain = { background: "transparent", border: 0, color: C.textDim, padding: 0, cursor: "pointer", fontSize: 12, textDecoration: "underline" };
const nameLink = { background: "transparent", border: 0, padding: 0, color: C.accent, fontWeight: 500, cursor: "pointer", fontSize: 14, textAlign: "left" };
const field = { boxSizing: "border-box", width: "100%", background: "transparent", border: `1px solid ${C.lineStrong}`, borderRadius: 4, padding: "0 10px", height: 36, color: C.text, fontSize: 14 };
const note = { fontSize: 12, color: C.textDim, lineHeight: 1.5 };

const KIND = { change: ["change", C.amber, C.amberBg], new: ["new", C.green, C.greenBg], check: ["check", C.teal, C.tealBg] };
const TYPE_LABEL = { DataObject: "Data Object" };
const ADDABLE = ["Actor", "Function", "DataObject", "Event", "Component", "Interface"];
const PROVIDER = { anthropic: "the Anthropic API", bedrock: "Amazon Bedrock" };
const FALLBACK = { Refused: "The provider declined to answer.", "Too Large": "The context is too large for the provider. Narrow the change.", "Provider Unavailable": "The provider could not be reached." };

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

// The panel's height is what is left of the window below its top edge, so the actions stay in view.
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

function CopyButton({ text, label }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
  };
  return <button onClick={copy} disabled={!text} style={btn(false, !text)}>{copied ? "Copied" : label}</button>;
}

function Section({ title, hint, children }) {
  return (
    <section>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", paddingBottom: 6 }}>
        <h2 style={lab}>{title}</h2>
        {hint && <span style={{ fontSize: 12, color: C.textFaint }}>{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function Row({ children, sub, action }) {
  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 0", borderTop: `1px solid ${C.line}` }}>
      <div style={{ flex: 1, minWidth: 0, lineHeight: 1.45, overflowWrap: "anywhere" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>{children}</div>
        {sub && <div style={{ ...note, marginTop: 3 }}>{sub}</div>}
      </div>
      {action}
    </div>
  );
}

const openButton = (label, onClick) => <button onClick={onClick} style={{ ...btn(false, false), height: 28, padding: "0 8px" }}>{label}</button>;

export function PlanPanel({ systemId, current, changeSet, elements, plan, onPlan, onOpenElement, onOpenDef, onAdd, onStartChangeSet, startBlocked, onClose }) {
  const [settings, setSettings] = useState(null);
  const [impact, setImpact] = useState(null);
  const [gone, setGone] = useState(false);
  const [preview, setPreview] = useState(null);     // { prompt, sent, verify }
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState("");
  const [show, setShow] = useState(null);           // "sent" | "answer"
  const aside = useRef(null), seq = useRef(0);
  const height = useFittedHeight(aside);
  const narrow = useNarrow();
  const set = (patch) => onPlan((p) => ({ ...p, ...(typeof patch === "function" ? patch(p) : patch) }));

  // The plan follows what is open until its change is described; then it stays on that subject.
  const subject = plan.subject ?? current;
  const moved = plan.subject && current.key !== plan.subject.key;
  const openElement = (id) => { onOpenElement(id); if (narrow) onClose(); };

  useEffect(() => { api.assistantSettings().then(setSettings).catch(() => setSettings({ provider: "none", skills: [] })); }, []);

  const subjectKey = `${subject.key}|${(subject.ids || []).join(",")}`;
  useEffect(() => {
    let live = true;
    setImpact(null);
    const none = !subject.elementId && !(subject.ids || []).length;
    if (none) { setImpact({ elements: [], rules: [], findings: [] }); setGone(false); return; }
    api.changeImpact({ systemId, elementId: subject.elementId, elementIds: (subject.ids || []).join(","), changeSetId: changeSet?.id })
      .then((r) => { if (live) { setImpact(r); setGone(false); } })
      .catch(() => { if (live) { setImpact({ elements: [], rules: [], findings: [] }); setGone(true); } });
    return () => { live = false; };
  }, [systemId, subjectKey, changeSet?.id, elements]); // eslint-disable-line react-hooks/exhaustive-deps

  const report = plan.result?.outcome === "Answered" ? plan.result.report : null;
  const answered = (report?.questions || []).map((q) => ({ question: q, answer: (plan.answers[q] || "").trim() })).filter((d) => d.answer);
  const decided = [...plan.decided.filter((d) => !answered.some((a) => a.question === d.question)), ...answered];
  const payload = (skill) => ({
    systemId, changeSetId: changeSet?.id || null, skill, request: plan.request, decided,
    elementIds: (impact?.elements || []).map((e) => e.id), rule: subject.rule || null,
  });

  // The brief to copy and what would be sent: built by the engine, nothing leaves it.
  useEffect(() => {
    if (!impact) return;
    const n = ++seq.current;
    const t = setTimeout(() => {
      Promise.all([api.assistantRun({ ...payload("contour-workshop"), ask: false }), api.assistantRun({ ...payload("contour-verify"), ask: false })])
        .then(([brief, verify]) => { if (n === seq.current) setPreview({ prompt: brief.prompt, sent: brief.sent, verify: verify.prompt }); })
        .catch(() => { if (n === seq.current) setPreview(null); });
    }, 250);
    return () => clearTimeout(t);
  }, [impact, plan.request, JSON.stringify(decided), changeSet?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const info = settings?.skills.find((s) => s.id === "contour-workshop");
  const provider = !!info?.runsHere;
  const canSuggest = provider && !!plan.request.trim() && !!impact && !asking;
  const suggest = async () => {
    if (!canSuggest) return;
    const body = { ...payload("contour-workshop"), ask: true };
    const about = plan.request;
    setAsking(true); setFailed("");
    try {
      const result = await api.assistantRun(body);
      // Dropped if the Modeler cleared or rewrote the change while it was being read.
      onPlan((p) => (p.request === about ? { ...p, result, decided: body.decided, answers: {} } : p));
    } catch { setFailed("No suggestion: something in the change may be gone, or the engine could not be reached."); }
    finally { setAsking(false); }
  };

  const describe = (value) => set((p) => (value.trim()
    ? { request: value, subject: p.subject ?? current }
    : { ...NEW_PLAN }));

  const byName = new Map(elements.map((e) => [e.name, e]));
  const suggestions = report?.changes.map((c) => ({ ...c, id: c.id ?? byName.get(c.element)?.id ?? null })) || [];
  const touched = impact?.elements || [];
  const why = (e) => e.group === "opened" ? (TYPE_LABEL[e.elementType] || e.elementType)
    : e.group === "binds" ? `bound by ${subject.name}`
    : e.group === "uses" ? `${subject.name} ${e.via} it` : e.via || `depends on ${subject.name}`;
  const brief = preview?.prompt && suggestions.length
    ? `${preview.prompt}\n\nSuggested so far:\n${suggestions.map((c) => `- ${c.element} (${c.kind}): ${c.what}`).join("\n")}`
    : preview?.prompt;

  return (
    <aside ref={aside} aria-label="Plan a change" style={{
      boxSizing: "border-box", background: C.bg, display: "flex", flexDirection: "column", minHeight: 0,
      ...(narrow ? { position: "fixed", inset: 0, zIndex: 1300 }
        : { flex: "0 0 520px", position: "sticky", top: 0, alignSelf: "flex-start", height: height ?? "100vh", borderLeft: `1px solid ${C.line}` }),
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 20px", borderBottom: `1px solid ${C.line}` }}>
        <span style={{ fontSize: 16, fontWeight: 500 }}>Plan a change</span>
        <span style={{ color: C.textDim, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{subject.name}</span>
        <span style={{ flex: 1 }} />
        <button onClick={onClose} aria-label="Close" title="Close" style={btn(false, false)}>✕</button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 20px", display: "flex", flexDirection: "column", gap: 20 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label htmlFor="plan-change" style={note}>What should be different?</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input id="plan-change" value={plan.request} maxLength={4000} onChange={(e) => describe(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) suggest(); }} style={{ ...field, flex: 1, minWidth: 0 }} />
            {provider && <button onClick={suggest} disabled={!canSuggest} style={{ ...btn(true, !canSuggest), height: 36 }}>{asking ? "Reading…" : "Suggest"}</button>}
          </div>
          {(plan.request || moved) && (
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              {moved && <button onClick={() => set({ subject: current, result: null, answers: {}, decided: [] })} style={plain}>Make this about {current.name}</button>}
              {plan.request && <button onClick={() => set({ ...NEW_PLAN })} style={plain}>Clear</button>}
            </div>
          )}
          {settings?.problem && <div style={{ ...note, color: C.amber }}>The provider is not usable: {settings.problem}</div>}
          {failed && <div style={{ ...note, color: C.amber }}>{failed}</div>}
          {gone && <div style={{ ...note, color: C.amber }}>This is no longer in the model. Clear the change to start from what is open.</div>}
          {plan.result && !["Answered", "Prompt To Copy"].includes(plan.result.outcome) && (
            <div style={{ ...note, color: C.amber }}>{FALLBACK[plan.result.outcome]} Copy the brief to your own agent instead.</div>
          )}
          {plan.result?.outcome === "Prompt To Copy" && <div style={{ ...note, color: C.amber }}>No suggestion could be made here. Copy the brief to your own agent instead.</div>}
        </div>

        {asking && <div role="status" style={note}>Reading the model…</div>}

        {report ? (
          <Section title="What changes" hint="suggested — you make the edits">
            {suggestions.length === 0 && <div style={note}>Nothing needs to change.</div>}
            {suggestions.map((c, i) => {
              const [label, color, bg] = KIND[c.id && c.kind === "new" ? "change" : c.kind];
              const type = ADDABLE.find((t) => t.toLowerCase() === c.type.replace(/\s+/g, "").toLowerCase());
              return (
                <Row key={`${c.element}:${i}`} sub={c.what}
                  action={c.id ? openButton("Open", () => openElement(c.id)) : c.kind === "new" && type && onAdd ? openButton("Add", () => onAdd(type, c.element)) : null}>
                  {c.id ? <button onClick={() => openElement(c.id)} style={nameLink}>{c.element}</button> : <span style={{ fontWeight: 500 }}>{c.element}</span>}
                  <span style={chip(color, bg)}>{c.kind === "new" && !c.id ? `new ${TYPE_LABEL[c.type] || c.type}` : label}</span>
                </Row>
              );
            })}
          </Section>
        ) : (
          <Section title="What it touches" hint="read from the model">
            {!impact && <div style={note}>Reading…</div>}
            {impact && !touched.length && (
              <div style={note}>{subject.rule ? `No element is bound by ${subject.name}.` : "Open an element to see what a change to it touches."}</div>
            )}
            {touched.map((e) => (
              <Row key={e.id} sub={why(e)} action={openButton("Open", () => openElement(e.id))}>
                <button onClick={() => openElement(e.id)} style={nameLink}>{e.name}</button>
                {e.group === "opened" && <span style={chip(C.teal, C.tealBg)}>opened</span>}
              </Row>
            ))}
          </Section>
        )}

        {impact?.rules.length > 0 && (
          <Section title="Must stay true">
            {impact.rules.map((r) => (
              <Row key={r.id} sub={r.description}>
                <button onClick={() => { onOpenDef(r.kind, r.name); if (narrow) onClose(); }} style={nameLink}>{r.name}</button>
                <span style={r.kind === "Guardrail" ? chip(C.purple, C.purpleBg) : chip(C.amber, C.amberBg)}>{r.kind}</span>
              </Row>
            ))}
          </Section>
        )}

        {impact?.findings.length > 0 && (
          <Section title="Already broken here" hint="fix with this change or before it">
            {impact.findings.map((f, i) => (
              <Row key={i} action={openButton("Fix", () => openElement(f.elementId))}>
                <span style={f.kind === "wrong" ? chip(C.red, C.redBg) : chip(C.amber, C.amberBg)}>{f.kind === "wrong" ? "Wrong" : "Gap"}</span>
                <span>{f.finding}</span>
              </Row>
            ))}
          </Section>
        )}

        {(report?.questions.length > 0 || plan.decided.length > 0) && (
          <Section title="You decide" hint="Suggest again to use your answers">
            {plan.decided.map((d) => (
              <Row key={d.question} sub={d.question} action={openButton("✕", () => set((p) => ({ decided: p.decided.filter((x) => x.question !== d.question) })))}>
                <span>{d.answer}</span>
              </Row>
            ))}
            {(report?.questions || []).map((q, i) => (
              <div key={q} style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 0", borderTop: `1px solid ${C.line}` }}>
                <label htmlFor={`plan-q${i}`} style={{ lineHeight: 1.45 }}>{q}</label>
                <input id={`plan-q${i}`} value={plan.answers[q] || ""} placeholder="Your answer" maxLength={500}
                  onChange={(e) => { const v = e.target.value; set((p) => ({ answers: { ...p.answers, [q]: v } })); }}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) suggest(); }} style={{ ...field, height: 32, fontSize: 13 }} />
              </div>
            ))}
          </Section>
        )}

        {plan.result?.outcome === "Answered" && plan.result.answer && (
          <div>
            {report && <button onClick={() => setShow((v) => (v === "answer" ? null : "answer"))} aria-expanded={show === "answer"} style={plain}>{show === "answer" ? "Hide the reasoning" : "Reasoning"}</button>}
            {(!report || show === "answer") && (
              <div style={{ marginTop: 8 }}><AssistantMarkdown text={plan.result.answer} elements={elements} onOpenElement={openElement} /></div>
            )}
          </div>
        )}
      </div>

      <div style={{ borderTop: `1px solid ${C.line}`, padding: "12px 20px", display: "flex", flexDirection: "column", gap: 10, background: C.panel }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <button onClick={() => onStartChangeSet?.(plan.request.trim())} disabled={!onStartChangeSet} title={onStartChangeSet ? "" : startBlocked} style={btn(true, !onStartChangeSet)}>Start change set</button>
          <CopyButton text={brief} label="Copy brief" />
          <span style={{ flex: 1 }} />
          <CopyButton text={preview?.verify} label="Check against code" />
        </div>
        <div style={note}>
          {provider
            ? <>Suggest sends this change to {PROVIDER[settings.provider]}. <button onClick={() => setShow((v) => (v === "sent" ? null : "sent"))} aria-expanded={show === "sent"} style={plain}>What is sent</button>.</>
            : "No provider: everything here is read from the model. Nothing leaves the engine."}
          {" "}Check against code copies a prompt for your own agent.
        </div>
        {show === "sent" && <ul style={{ ...note, margin: 0, paddingLeft: 18, maxHeight: 160, overflowY: "auto" }}>{(preview?.sent || []).map((s, i) => <li key={i}>{s}</li>)}</ul>}
      </div>
    </aside>
  );
}
